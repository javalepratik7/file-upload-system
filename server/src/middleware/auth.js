import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { db } from '../lib/mysql.js';
import { HttpError } from '../utils/httpError.js';

export function signToken(user) {
  return jwt.sign({ sub: String(user.id) }, config.jwt.secret, { expiresIn: config.jwt.expiresIn });
}

// Requires "Authorization: Bearer <token>" and loads req.user.
export async function requireAuth(req, _res, next) {
  const header = req.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) throw new HttpError(401, 'Login required');

  let payload;
  try {
    payload = jwt.verify(token, config.jwt.secret);
  } catch {
    throw new HttpError(401, 'Invalid or expired token');
  }
  const [rows] = await db.query('SELECT id, email, plan FROM users WHERE id = ?', [payload.sub]);
  if (!rows.length) throw new HttpError(401, 'User no longer exists');
  req.user = rows[0];
  next();
}
