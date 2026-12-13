import path from 'node:path';

// Never use a user-supplied file name as-is in a storage key or header:
// "../../etc/passwd", control characters, or 2,000-char names cause trouble.
// We keep it only for display; the object key uses a UUID.
export function sanitizeFileName(name) {
  const base = path.basename(String(name ?? '')).normalize('NFKC');
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')   // control characters
    .replace(/[/\\?%*:|"<>]/g, '_')          // path + shell-unsafe characters
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')                     // no hidden files / ".."
    .trim();
  const ext = path.extname(cleaned).slice(0, 16);
  const stem = cleaned.slice(0, cleaned.length - ext.length).slice(0, 200);
  return (stem || 'file') + ext;
}

// Safe for use inside an object key: ASCII only, no spaces.
export function keySafeName(name) {
  return sanitizeFileName(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
}
