// Queue + system stats for the dashboard. In a real app this would be
// admin-only; here any logged-in user can see it, for learning.
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { getQueue } from '../lib/queue.js';
import { db } from '../lib/mysql.js';

const router = Router();
router.use(requireAuth);

router.get('/stats', async (_req, res) => {
  const queue = getQueue();
  const [counts, workers, [statusRows]] = await Promise.all([
    queue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed'),
    queue.getWorkers(),
    db.query('SELECT status, COUNT(*) AS n FROM files GROUP BY status'),
  ]);
  res.json({
    queue: { ...counts, workers: workers.length },
    filesByStatus: Object.fromEntries(statusRows.map((r) => [r.status, Number(r.n)])),
  });
});

export default router;
