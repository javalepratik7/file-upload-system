import { Router } from 'express';
import { pingMysql } from '../lib/mysql.js';
import { pingStorage } from '../lib/storage.js';
import { pingRedis } from '../lib/redis.js';
import { pingClamav } from '../services/clamav.js';
import { config } from '../config/index.js';

const router = Router();
const TIMEOUT_MS = 3000;

// Runs one check with a timeout and measures how long it took.
async function check(fn) {
  const start = performance.now();
  let timer;
  try {
    const details = await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
      }),
    ]);
    return { status: 'up', latencyMs: Math.round(performance.now() - start), ...details };
  } catch (err) {
    return { status: 'down', latencyMs: Math.round(performance.now() - start), error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

// GET /api/health -> 200 if every required dependency is up, 503 otherwise.
// ClamAV is reported but doesn't fail the API: only the worker needs it.
router.get('/', async (_req, res) => {
  const [mysql, minio, redis, clamav] = await Promise.all([
    check(pingMysql),
    check(pingStorage),
    check(pingRedis),
    config.clamav.enabled ? check(pingClamav) : Promise.resolve({ status: 'disabled' }),
  ]);
  const services = { mysql, minio, redis, clamav };
  const allUp = [mysql, minio, redis].every((s) => s.status === 'up');

  res.status(allUp ? 200 : 503).json({
    status: allUp ? 'ok' : 'degraded',
    uptimeSec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    services,
  });
});

export default router;
