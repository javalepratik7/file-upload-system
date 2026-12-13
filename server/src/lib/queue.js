// The job queue between the API and the worker (BullMQ on Redis).
// API: "file X finished uploading"  ->  queue  ->  worker: validate, scan, process.
import { Queue } from 'bullmq';
import { createQueueConnection } from './redis.js';

export const QUEUE_NAME = 'file-processing';

export const DEFAULT_JOB_OPTIONS = {
  attempts: 4,                                     // retry transient failures (e.g. ClamAV busy)
  backoff: { type: 'exponential', delay: 5000 },   // 5s, 10s, 20s
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 5000 },                   // keep failures around for inspection
};

let queue;
export function getQueue() {
  queue ??= new Queue(QUEUE_NAME, {
    connection: createQueueConnection(),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  return queue;
}

// jobId = fileId makes this idempotent: calling /complete twice (or a retry
// from the client) does NOT queue the same file twice.
export async function enqueueFileProcessing(fileId) {
  await getQueue().add('process-file', { fileId }, { jobId: `file-${fileId}` });
}

export async function closeQueue() {
  if (queue) await queue.close();
}
