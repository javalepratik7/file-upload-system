import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { db } from '../lib/mysql.js';
import { HttpError } from '../utils/httpError.js';
import { requireAuth, signToken } from '../middleware/auth.js';
import { getUsage } from '../services/limits.js';
import { quotaFor } from '../services/fileRules.js';

const router = Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readCredentials(body) {
  const email = String(body?.email ?? '').trim().toLowerCase();
  const password = String(body?.password ?? '');
  if (!EMAIL_RE.test(email) || email.length > 255) throw new HttpError(400, 'Enter a valid email');
  if (password.length < 8 || password.length > 72) throw new HttpError(400, 'Password must be 8-72 characters');
  return { email, password };
}

// POST /api/auth/register  { email, password }
router.post('/register', async (req, res) => {
  const { email, password } = readCredentials(req.body);
  const hash = await bcrypt.hash(password, 10);
  try {
    const [result] = await db.query('INSERT INTO users (email, password_hash) VALUES (?, ?)', [email, hash]);
    const user = { id: result.insertId, email, plan: 'free' };
    res.status(201).json({ token: signToken(user), user });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'Email already registered');
    throw err;
  }
});

// POST /api/auth/login  { email, password }
router.post('/login', async (req, res) => {
  const { email, password } = readCredentials(req.body);
  const [rows] = await db.query('SELECT id, email, plan, password_hash FROM users WHERE email = ?', [email]);
  const row = rows[0];
  // Same error for "no such user" and "wrong password", so attackers can't probe emails.
  if (!row || !(await bcrypt.compare(password, row.password_hash))) {
    throw new HttpError(401, 'Wrong email or password');
  }
  const user = { id: row.id, email: row.email, plan: row.plan };
  res.json({ token: signToken(user), user });
});

// GET /api/auth/me -> current user + storage usage
router.get('/me', requireAuth, async (req, res) => {
  const used = await getUsage(req.user.id);
  res.json({ user: req.user, storage: { used, quota: quotaFor(req.user.plan) } });
});

export default router;
