import { Redis } from 'ioredis';
import { config } from '../config/index.js';

// General-purpose connection: health checks and rate limiting.
export const redis = new Redis({
  ...config.redis,
  connectTimeout: 5000,
  maxRetriesPerRequest: 1,
  // Keep retrying in the background, but don't spam logs.
  retryStrategy: (times) => Math.min(times * 500, 5000),
});

let lastError = '';
redis.on('error', (err) => {
  if (err.message !== lastError) {
    lastError = err.message;
    console.error(`[redis] ${err.message}`);
  }
});
redis.on('ready', () => {
  lastError = '';
});

// BullMQ needs its own connections with maxRetriesPerRequest: null, because
// workers use blocking commands that must wait indefinitely.
export function createQueueConnection() {
  return new Redis({ ...config.redis, maxRetriesPerRequest: null });
}

export async function pingRedis() {
  const reply = await redis.ping();
  return { reply };
}
