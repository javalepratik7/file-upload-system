// Periodic housekeeping (runs as a repeatable BullMQ job every few minutes).
//  1. PENDING uploads older than STALE_UPLOAD_MINUTES: the user gave up.
//     Abort the multipart upload (its parts cost storage!), delete any bytes,
//     mark FAILED so the quota space is released.
//  2. UPLOADED files that have sat unprocessed for a while: the queue job was
//     lost (e.g. Redis wiped). Re-queue them. This is called "reconciliation":
//     the DB is the source of truth, the queue is just a delivery mechanism.
import { AbortMultipartUploadCommand } from '@aws-sdk/client-s3';
import { db } from '../lib/mysql.js';
import { s3, BUCKET, deleteObject } from '../lib/storage.js';
import { getQueue } from '../lib/queue.js';
import { config } from '../config/index.js';

export async function cleanupStaleUploads(log) {
  const minutes = config.uploads.staleUploadMinutes;

  const [stale] = await db.query(
    `SELECT f.id, f.object_key, m.upload_id FROM files f
     LEFT JOIN multipart_uploads m ON m.file_id = f.id
     WHERE f.status = 'PENDING' AND f.created_at < NOW() - INTERVAL ? MINUTE
     LIMIT 500`,
    [minutes],
  );
  for (const f of stale) {
    if (f.upload_id) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: f.object_key, UploadId: f.upload_id }))
        .catch(() => {}); // already completed/aborted
    }
    await deleteObject(f.object_key).catch(() => {});
    await db.query(
      `UPDATE files SET status = 'FAILED', status_reason = 'upload expired' WHERE id = ? AND status = 'PENDING'`,
      [f.id],
    );
  }

  const [stuck] = await db.query(
    `SELECT id FROM files WHERE status = 'UPLOADED' AND updated_at < NOW() - INTERVAL 15 MINUTE LIMIT 500`,
  );
  for (const f of stuck) {
    await getQueue().add('process-file', { fileId: f.id }, { jobId: `file-${f.id}-requeue-${Date.now()}` });
  }

  if (stale.length || stuck.length) log.info({ expired: stale.length, requeued: stuck.length }, 'cleanup done');
  return { expired: stale.length, requeued: stuck.length };
}
