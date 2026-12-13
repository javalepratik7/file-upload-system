import { config } from './config/index.js';
import { createApp } from './app.js';
import { logger } from './lib/logger.js';
import { db } from './lib/mysql.js';
import { ensureBucket } from './lib/storage.js';
import { redis } from './lib/redis.js';
import { closeQueue } from './lib/queue.js';

const app = createApp();

// Create the bucket if needed. Not fatal: /api/health will report MinIO as down.
ensureBucket().catch((err) => logger.error(`[storage] Bucket setup failed: ${err.message}`));

const server = app.listen(config.port, () => {
  logger.info(`API listening on http://localhost:${config.port} (${config.env})`);
});

async function shutdown(signal) {
  logger.info(`${signal} received, shutting down...`);
  server.close();
  await Promise.allSettled([db.end(), redis.quit(), closeQueue()]);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
