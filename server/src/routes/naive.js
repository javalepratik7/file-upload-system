// ⚠️  THE NAIVE APPROACH, kept only to compare against. Do not copy this.
// The file goes: browser -> Express (fully buffered in RAM by multer) -> MinIO.
// Every byte crosses this server twice, and memory grows with each upload.
import { Router } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { putObject } from '../lib/storage.js';
import { keySafeName } from '../utils/sanitize.js';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),           // the whole file in a Buffer
  limits: { fileSize: 500 * 1024 * 1024 },
});

let active = 0;
let peakRss = 0;
const sample = () => { peakRss = Math.max(peakRss, process.memoryUsage().rss); };
setInterval(sample, 100).unref();

// POST /api/naive/upload  (multipart/form-data, field "file")
function track(_req, res, next) {
  active++;
  sample();
  res.on('close', () => { active--; });
  next();
}

router.post('/upload', track, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Send a file in field "file"' });
  sample();
  const key = `naive/${randomUUID()}_${keySafeName(req.file.originalname)}`;
  await putObject(key, req.file.buffer, req.file.mimetype);
  res.status(201).json({ key, size: req.file.size });
});

// GET /api/naive/stats -> memory of THIS process, for the load test.
router.get('/stats', (_req, res) => {
  const m = process.memoryUsage();
  res.json({ activeUploads: active, rssMB: +(m.rss / 1048576).toFixed(1), peakRssMB: +(peakRss / 1048576).toFixed(1) });
});

router.post('/stats/reset', (_req, res) => { peakRss = process.memoryUsage().rss; res.status(204).end(); });

export default router;
