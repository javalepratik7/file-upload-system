import { db } from '../lib/mysql.js';
import { redis } from '../lib/redis.js';
import { config } from '../config/index.js';
import { HttpError } from '../utils/httpError.js';
import { ALLOWED_TYPES, categoryOf, maxBytesFor, quotaFor } from './fileRules.js';

const fmt = (bytes) => `${(bytes / 1024 / 1024).toFixed(0)} MB`;

// 1) Per-file: type allowed? size within the limit for that type?
export function checkFile({ mimeType, size }) {
  if (!categoryOf(mimeType)) {
    throw new HttpError(415, `File type "${mimeType}" is not allowed`, {
      allowed: Object.keys(ALLOWED_TYPES),
    });
  }
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, 'Invalid file size');
  const max = maxBytesFor(mimeType);
  if (size > max) throw new HttpError(413, `File is too large: max ${fmt(max)} for ${categoryOf(mimeType)}s`);
}

// Storage a user is using. PENDING/UPLOADED/SCANNING count too: they RESERVE
// space, otherwise someone could start 100 uploads at once to bypass the quota.
export async function getUsage(userId) {
  const [rows] = await db.query(
    `SELECT COALESCE(SUM(size_bytes), 0) AS used FROM files
     WHERE user_id = ? AND status NOT IN ('QUARANTINED', 'FAILED')`,
    [userId],
  );
  return Number(rows[0].used);
}

// 2) Per-user: storage quota by plan.
export async function checkQuota(user, size) {
  const quota = quotaFor(user.plan);
  const used = await getUsage(user.id);
  if (used + size > quota) {
    throw new HttpError(413, `Storage quota exceeded: ${fmt(used)} of ${fmt(quota)} used`, { used, quota });
  }
  return { used, quota };
}

// 3) Per-time-window: max N upload starts per user per hour.
// Fixed-window counter in Redis: INCR is atomic, so it's correct even with
// many API servers running at once (an in-memory counter would not be).
export async function checkRateLimit(userId) {
  const limit = config.uploads.uploadsPerHour;
  const window = Math.floor(Date.now() / 3_600_000);
  const key = `ratelimit:uploads:${userId}:${window}`;
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 3600);
  if (count > limit) {
    const retryAfter = 3600 - Math.floor((Date.now() / 1000) % 3600);
    throw new HttpError(429, `Upload limit reached: ${limit} uploads per hour`, { retryAfter });
  }
  return { count, limit };
}
