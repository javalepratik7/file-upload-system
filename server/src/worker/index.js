// Worker process entry: `npm run worker`. Run as many copies as you like;
// BullMQ makes sure each job is handled by exactly one of them at a time.
import { Worker } from 'bullmq';
import { QUEUE_NAME, getQueue, closeQueue } from '../lib/queue.js';
import { createQueueConnection, redis } from '../lib/redis.js';
import { db } from '../lib/mysql.js';
import { logger } from '../lib/logger.js';
import { processFile } from './processFile.js';
import { cleanupStaleUploads } from './cleanup.js';

const log = logger.child({ component: 'worker' });
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? 4);

async function handle(job) {
  if (job.name === 'cleanup') return cleanupStaleUploads(log);
  if (job.name !== 'process-file') throw new Error(`unknown job ${job.name}`);

  const { fileId } = job.data;
  try {
    return await processFile(fileId, log.child({ fileId, attempt: job.attemptsMade + 1 }));
  } catch (err) {
    const lastAttempt = err.name === 'UnrecoverableError' || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    // Retrying: put it back to UPLOADED so the next attempt starts clean.
    // Out of retries: FAILED, with the reason, so the user sees what happened.
    await db.query(
      `UPDATE files SET status = ?, status_reason = ? WHERE id = ? AND status IN ('UPLOADED', 'SCANNING')`,
      lastAttempt ? ['FAILED', `processing failed: ${err.message}`.slice(0, 255), fileId] : ['UPLOADED', null, fileId],
    );
    throw err; // let BullMQ record the failure and schedule the retry
  }
}

const worker = new Worker(QUEUE_NAME, handle, { connection: createQueueConnection(), concurrency: CONCURRENCY });

worker.on('ready', () => log.info({ concurrency: CONCURRENCY }, 'worker ready, waiting for jobs'));
worker.on('completed', (job, result) => job.name === 'process-file' && log.info({ jobId: job.id, result }, 'job completed'));
worker.on('failed', (job, err) => log.error({ jobId: job?.id, attempt: job?.attemptsMade, err: err.message }, 'job failed'));

// Schedule the cleanup job every 5 minutes (upsert = safe to call on every start).
await getQueue().upsertJobScheduler('cleanup-stale', { every: 5 * 60_000 }, { name: 'cleanup' });

async function shutdown(signal) {
  log.info(`${signal} received: finishing current jobs...`);
  await worker.close(); // waits for in-flight jobs; unfinished ones are retried by another worker
  await Promise.allSettled([closeQueue(), db.end(), redis.quit()]);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
