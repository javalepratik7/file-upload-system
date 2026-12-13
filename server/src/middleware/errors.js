import { HttpError } from '../utils/httpError.js';

export function notFound(_req, res) {
  res.status(404).json({ error: 'Not found' });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  // Body too large (express.json limit) or invalid JSON.
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });

  if (err instanceof HttpError) {
    if (err.details?.retryAfter) res.set('Retry-After', String(err.details.retryAfter));
    return res.status(err.status).json({ error: err.message, ...(err.details && { details: err.details }) });
  }
  req.log?.error({ err }, 'unhandled error');
  res.status(500).json({ error: 'Internal server error' });
}
