import { Queue, Worker, type Job, type WorkerOptions, type QueueOptions } from 'bullmq';
import { config } from './index.js';
import { logger } from './logger.js';
import { instrumentSyncJob } from './metrics.js';
import { bullmqConnectionOptions } from './redisConnection.js';

/**
 * BullMQ connection configuration.
 *
 * Uses the full REDIS_URL — host, port, username, password, database index,
 * and rediss:// TLS — the same material the cache client passes to ioredis.
 * BullMQ copies this options object into its own client for each Queue and
 * Worker, with maxRetriesPerRequest left null for blocking commands.
 *
 * Why BullMQ over node-cron?
 * ─────────────────────────
 * If this API scales to N servers, a standard cron package runs on ALL N servers
 * simultaneously. BullMQ uses Redis as a distributed lock — guaranteeing that
 * even with 10 servers running, the API-Football fetch happens exactly ONCE
 * per interval. This protects rate limits and prevents database collisions.
 */
const connection = bullmqConnectionOptions(config.REDIS_URL);

/**
 * Default job options applied to all queues.
 */
const defaultJobOptions: QueueOptions['defaultJobOptions'] = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 5000, // 5s → 10s → 20s
  },
  removeOnComplete: {
    age: 3600, // Keep completed jobs for 1 hour
    count: 100, // Keep last 100 completed jobs
  },
  removeOnFail: {
    age: 86400, // Keep failed jobs for 24 hours
    count: 500, // Keep last 500 failed jobs
  },
};

/* ── Queue Instances ────────────────────────────────────── */

function watchQueue(queue: Queue): Queue {
  // BullMQ re-emits ioredis errors. With no listener, Node treats that as an
  // uncaught exception and the HTTP server shuts down while Redis is asleep.
  queue.on('error', (err: Error) => {
    logger.error({ err, queue: queue.name }, 'BullMQ queue connection error');
  });
  return queue;
}

export const syncLeaguesQueue = watchQueue(
  new Queue('sync-leagues', {
    connection,
    defaultJobOptions,
  }),
);

export const syncTeamsQueue = watchQueue(
  new Queue('sync-teams', {
    connection,
    defaultJobOptions,
  }),
);

export const syncMatchesQueue = watchQueue(
  new Queue('sync-matches', {
    connection,
    defaultJobOptions,
  }),
);

export const syncLiveMatchesQueue = watchQueue(
  new Queue('sync-live-matches', {
    connection,
    defaultJobOptions,
  }),
);

/* ── Worker Factory ─────────────────────────────────────── */

/**
 * Creates a BullMQ Worker with standardized error handling and logging.
 * Each attempt of the processor is timed and counted in
 * `sync_job_runs_total` and `sync_job_duration_seconds`.
 *
 * @param queueName - Name of the queue this worker processes
 * @param processor - Async function that processes each job
 * @param opts - Optional worker configuration overrides
 */
export function createWorker(
  queueName: string,
  processor: (job: Job) => Promise<void>,
  opts?: Partial<WorkerOptions>,
): Worker {
  const worker = new Worker(queueName, instrumentSyncJob(queueName, processor), {
    connection,
    concurrency: 1, // Process one job at a time to respect rate limits
    ...opts,
  });

  worker.on('completed', (job) => {
    logger.info(
      { queue: queueName, jobId: job.id, jobName: job.name },
      'Job completed successfully',
    );
  });

  worker.on('failed', (job, err) => {
    logger.error({ queue: queueName, jobId: job?.id, jobName: job?.name, err }, 'Job failed');
  });

  worker.on('error', (err) => {
    logger.error({ queue: queueName, err }, 'Worker error');
  });

  logger.info({ queue: queueName }, 'Worker initialized');

  return worker;
}

/* ── Queue Cleanup ──────────────────────────────────────── */

/**
 * Gracefully close all queues and workers.
 * Called during server shutdown to ensure no orphaned Redis connections.
 */
const allQueues: Queue[] = [
  syncLeaguesQueue,
  syncTeamsQueue,
  syncMatchesQueue,
  syncLiveMatchesQueue,
];

export async function closeAllQueues(): Promise<void> {
  await Promise.all(allQueues.map((q) => q.close()));
  logger.info('All BullMQ queues closed');
}
