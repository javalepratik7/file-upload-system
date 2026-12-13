// Everything about a file's metadata row + talking to storage for it.
// Routes stay thin; the upload logic lives here so it can be tested and reused.
import { randomUUID } from 'node:crypto';
import {
  PutObjectCommand, GetObjectCommand, CreateMultipartUploadCommand, UploadPartCommand,
  ListPartsCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { db } from '../lib/mysql.js';
import { s3, s3Public, BUCKET, headObject, deleteObject } from '../lib/storage.js';
import { enqueueFileProcessing } from '../lib/queue.js';
import { config } from '../config/index.js';
import { HttpError } from '../utils/httpError.js';
import { sanitizeFileName, keySafeName } from '../utils/sanitize.js';

const { uploads } = config;

// uploads/{userId}/{date}/{uuid}_{name}: unique, unguessable, grouped per user.
function buildObjectKey(userId, fileId, name) {
  const date = new Date().toISOString().slice(0, 10);
  return `uploads/${userId}/${date}/${fileId}_${keySafeName(name)}`;
}

export async function getOwnedFile(userId, fileId) {
  const [rows] = await db.query(
    `SELECT f.*, m.upload_id, m.part_size, m.total_parts
     FROM files f LEFT JOIN multipart_uploads m ON m.file_id = f.id
     WHERE f.id = ?`,
    [fileId],
  );
  const file = rows[0];
  // 404 (not 403) for other people's files, so ids can't be probed.
  if (!file || file.user_id !== userId) throw new HttpError(404, 'File not found');
  return file;
}

async function setStatus(fileId, status, reason = null) {
  await db.query('UPDATE files SET status = ?, status_reason = ? WHERE id = ?', [status, reason, fileId]);
}

// ---------- 1. INIT: validate (done by caller), create row, return how to upload ----------
export async function initUpload(user, { fileName, mimeType, size }) {
  const fileId = randomUUID();
  const name = sanitizeFileName(fileName);
  const key = buildObjectKey(user.id, fileId, name);
  const multipart = size > uploads.multipartThreshold;

  await db.query(
    `INSERT INTO files (id, user_id, object_key, original_name, mime_type, size_bytes, upload_type, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
    [fileId, user.id, key, name, mimeType, size, multipart ? 'multipart' : 'single'],
  );

  if (!multipart) {
    // A presigned PUT: valid for ONE key, ONE content type, for 5 minutes.
    const uploadUrl = await getSignedUrl(
      s3Public,
      new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: mimeType }),
      { expiresIn: uploads.uploadUrlExpiresSec },
    );
    return { fileId, mode: 'single', uploadUrl, headers: { 'Content-Type': mimeType }, expiresIn: uploads.uploadUrlExpiresSec };
  }

  // Multipart: S3 gives us an UploadId; parts are signed on demand later.
  const { UploadId } = await s3.send(
    new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: key, ContentType: mimeType }),
  );
  const partSize = uploads.partSize;
  const totalParts = Math.ceil(size / partSize);
  if (totalParts > 10_000) throw new HttpError(413, 'File needs more than 10,000 parts');
  await db.query(
    'INSERT INTO multipart_uploads (file_id, upload_id, part_size, total_parts) VALUES (?, ?, ?, ?)',
    [fileId, UploadId, partSize, totalParts],
  );
  return { fileId, mode: 'multipart', partSize, totalParts };
}

// ---------- 2a. MULTIPART: sign URLs for specific parts ----------
export async function signParts(file, partNumbers) {
  if (file.upload_type !== 'multipart') throw new HttpError(400, 'Not a multipart upload');
  if (file.status !== 'PENDING') throw new HttpError(409, `Upload is already ${file.status}`);
  if (!Array.isArray(partNumbers) || partNumbers.length === 0 || partNumbers.length > 100) {
    throw new HttpError(400, 'partNumbers must be an array of 1-100 numbers');
  }
  const urls = {};
  for (const n of partNumbers) {
    if (!Number.isInteger(n) || n < 1 || n > file.total_parts) throw new HttpError(400, `Invalid part number ${n}`);
    urls[n] = await getSignedUrl(
      s3Public,
      new UploadPartCommand({ Bucket: BUCKET, Key: file.object_key, UploadId: file.upload_id, PartNumber: n }),
      { expiresIn: uploads.uploadUrlExpiresSec },
    );
  }
  return { urls, expiresIn: uploads.uploadUrlExpiresSec };
}

// ---------- 2b. MULTIPART: which parts does S3 already have? (resume) ----------
// S3 is the source of truth: a part that reached storage counts, even if the
// browser crashed before it could tell us.
export async function listUploadedParts(file) {
  if (file.upload_type !== 'multipart') throw new HttpError(400, 'Not a multipart upload');
  const parts = [];
  let marker;
  do {
    const page = await s3.send(new ListPartsCommand({
      Bucket: BUCKET, Key: file.object_key, UploadId: file.upload_id, PartNumberMarker: marker,
    }));
    for (const p of page.Parts ?? []) parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: Number(p.Size) });
    marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
  } while (marker);
  return parts;
}

// ---------- 3. COMPLETE: verify the bytes really arrived, then queue processing ----------
export async function completeUpload(file) {
  // Idempotent: a retried /complete after success just returns the current state.
  if (file.status !== 'PENDING') return { status: file.status };

  if (file.upload_type === 'multipart') {
    const parts = await listUploadedParts(file);
    if (parts.length !== file.total_parts) {
      throw new HttpError(409, `Only ${parts.length} of ${file.total_parts} parts uploaded`, {
        uploaded: parts.map((p) => p.partNumber),
      });
    }
    await s3.send(new CompleteMultipartUploadCommand({
      Bucket: BUCKET,
      Key: file.object_key,
      UploadId: file.upload_id,
      MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
    }));
  }

  // Never trust the client's "done": check the object exists with the declared size.
  const head = await headObject(file.object_key);
  if (!head) throw new HttpError(409, 'File not found in storage yet. Upload it first.');
  if (head.size !== Number(file.size_bytes)) {
    await deleteObject(file.object_key);
    await setStatus(file.id, 'FAILED', `size mismatch: declared ${file.size_bytes}, got ${head.size}`);
    throw new HttpError(422, 'Uploaded size does not match the declared size');
  }

  await setStatus(file.id, 'UPLOADED');
  await enqueueFileProcessing(file.id);
  return { status: 'UPLOADED' };
}

// ---------- READ / DOWNLOAD / DELETE ----------
async function signGet(key, downloadName) {
  return getSignedUrl(
    s3Public,
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: key,
      ...(downloadName && {
        ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      }),
    }),
    { expiresIn: uploads.downloadUrlExpiresSec },
  );
}

export async function toApi(file) {
  return {
    id: file.id,
    name: file.original_name,
    mimeType: file.mime_type,
    detectedMime: file.detected_mime,
    size: Number(file.size_bytes),
    uploadType: file.upload_type,
    status: file.status,
    statusReason: file.status_reason,
    // Thumbnails only for READY files, via short-lived signed URLs (never raw paths).
    thumbnailUrl: file.status === 'READY' && file.thumbnail_key ? await signGet(file.thumbnail_key) : null,
    createdAt: file.created_at,
    updatedAt: file.updated_at,
  };
}

export async function listFiles(userId, { page = 1, pageSize = 20 } = {}) {
  const limit = Math.min(Math.max(pageSize, 1), 100);
  const offset = (Math.max(page, 1) - 1) * limit;
  const [rows] = await db.query(
    'SELECT * FROM files WHERE user_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?',
    [userId, limit, offset],
  );
  const [[{ total }]] = await db.query('SELECT COUNT(*) AS total FROM files WHERE user_id = ?', [userId]);
  return { files: await Promise.all(rows.map(toApi)), page, pageSize: limit, total: Number(total) };
}

export async function getDownloadUrl(file) {
  // The security gate: nothing is downloadable until the worker says it's safe.
  if (file.status !== 'READY') {
    throw new HttpError(409, `File is not downloadable (status: ${file.status})`);
  }
  return { url: await signGet(file.object_key, file.original_name), expiresIn: uploads.downloadUrlExpiresSec };
}

export async function deleteFile(file) {
  if (file.status === 'PENDING' && file.upload_type === 'multipart') {
    // Abandoned multipart uploads keep their parts (and cost storage) until aborted.
    await s3.send(new AbortMultipartUploadCommand({
      Bucket: BUCKET, Key: file.object_key, UploadId: file.upload_id,
    })).catch(() => {});
  }
  await deleteObject(file.object_key);
  if (file.thumbnail_key) await deleteObject(file.thumbnail_key);
  await db.query('DELETE FROM files WHERE id = ?', [file.id]);
}
