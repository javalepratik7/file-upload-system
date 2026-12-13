// What we accept and how big it may be. Checked BEFORE issuing an upload URL
// ("reject early"), and checked again by the worker using magic bytes, because
// the client's claimed type can be a lie.
import { config } from '../config/index.js';

export const ALLOWED_TYPES = Object.freeze({
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/gif': 'image',
  'image/webp': 'image',
  'application/pdf': 'document',
  'video/mp4': 'video',
  'video/webm': 'video',
  'video/quicktime': 'video',
  'video/matroska': 'video',    // .mkv (what Chrome on Linux and the magic-byte check report)
  'video/x-matroska': 'video',  // .mkv (older name some systems still use)
});

export function categoryOf(mime) {
  return ALLOWED_TYPES[mime] ?? null;
}

export function maxBytesFor(mime) {
  const category = categoryOf(mime);
  return category ? config.uploads.maxBytes[category] : 0;
}

export function quotaFor(plan) {
  return config.uploads.quotaBytes[plan] ?? config.uploads.quotaBytes.free;
}
