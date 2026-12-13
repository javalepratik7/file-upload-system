// The security gate + processing pipeline for ONE uploaded file.
//
//   UPLOADED -> SCANNING -> (1) magic bytes  -> (2) virus scan -> (3) thumbnail -> READY
//                               \__ mismatch      \__ infected
//                                   QUARANTINED       QUARANTINED
//
// Runs in the worker process, never in the API request, so uploads return
// instantly and heavy work scales separately (just start more workers).
import { GetObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { UnrecoverableError } from 'bullmq';
import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import { db } from '../lib/mysql.js';
import { s3, BUCKET, putObject, deleteObject } from '../lib/storage.js';
import { config } from '../config/index.js';
import { categoryOf } from '../services/fileRules.js';
import { scanStream } from '../services/clamav.js';

const TERMINAL = new Set(['READY', 'QUARANTINED', 'FAILED']);

async function update(fileId, fields) {
  const keys = Object.keys(fields);
  await db.query(
    `UPDATE files SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
    [...keys.map((k) => fields[k]), fileId],
  );
}

async function getObjectStream(key, range) {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: range }));
  return res.Body; // a Node Readable stream
}

async function streamToBuffer(stream, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const c of stream) {
    total += c.length;
    if (total > maxBytes) throw new UnrecoverableError('file too large to process');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// Move the object out of uploads/ so nothing can ever serve it, and record why.
async function quarantine(file, reason, log) {
  const newKey = `quarantine/${file.object_key}`;
  await s3.send(new CopyObjectCommand({
    Bucket: BUCKET, Key: newKey, CopySource: `${BUCKET}/${encodeURI(file.object_key)}`,
  }));
  await deleteObject(file.object_key);
  await update(file.id, { status: 'QUARANTINED', status_reason: reason, object_key: newKey });
  log.warn({ fileId: file.id, reason }, 'file quarantined');
  return { status: 'QUARANTINED', reason };
}

// Step 1: what IS this file? Read only the first 4 KB and check its signature
// (JPEG starts FF D8 FF, PNG 89 50 4E 47, PDF 25 50 44 46 "%PDF", ...).
async function detectType(file) {
  const head = await streamToBuffer(await getObjectStream(file.object_key, 'bytes=0-4099'), 8192);
  return fileTypeFromBuffer(head); // { ext, mime } or undefined
}

async function makeThumbnail(file) {
  const input = await streamToBuffer(await getObjectStream(file.object_key), config.uploads.maxBytes.image);
  const thumb = await sharp(input, { limitInputPixels: 100_000_000 }) // guards against "pixel bombs"
    .rotate()                                   // respect EXIF orientation
    .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer();
  const key = `thumbnails/${file.user_id}/${file.id}.webp`;
  await putObject(key, thumb, 'image/webp');
  return key;
}

export async function processFile(fileId, log) {
  const [rows] = await db.query('SELECT * FROM files WHERE id = ?', [fileId]);
  const file = rows[0];
  // Idempotency: the job may run twice (retry, duplicate event). Skip if done.
  if (!file) return { skipped: 'deleted' };
  if (TERMINAL.has(file.status)) return { skipped: file.status };
  if (file.status === 'PENDING') throw new UnrecoverableError('file was never completed');

  await update(fileId, { status: 'SCANNING', status_reason: null });

  // (1) Magic bytes: never trust the extension or the browser's Content-Type.
  const detected = await detectType(file);
  if (!detected) return quarantine(file, 'unknown file signature', log);
  if (!categoryOf(detected.mime)) return quarantine(file, `disallowed real type ${detected.mime}`, log);
  if (categoryOf(detected.mime) !== categoryOf(file.mime_type)) {
    return quarantine(file, `claimed ${file.mime_type} but is really ${detected.mime}`, log);
  }
  await update(fileId, { detected_mime: detected.mime });

  // (2) Virus scan: stream the whole object through clamd.
  if (config.clamav.enabled) {
    const result = await scanStream(await getObjectStream(file.object_key));
    if (!result.clean) return quarantine(file, `virus detected: ${result.virus}`, log);
  }

  // (3) Processing: thumbnails for images. (Video transcoding with ffmpeg,
  // text extraction for search, etc. would go here too.)
  let thumbnailKey = null;
  if (categoryOf(detected.mime) === 'image') {
    try {
      thumbnailKey = await makeThumbnail(file);
    } catch (err) {
      if (err instanceof UnrecoverableError) throw err;
      return quarantine(file, `corrupt image: ${err.message}`, log);
    }
  }

  await update(fileId, { status: 'READY', thumbnail_key: thumbnailKey });
  log.info({ fileId, mime: detected.mime }, 'file ready');
  return { status: 'READY' };
}
