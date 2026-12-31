import { type Job } from 'bullmq';
import { beforeEach, describe, expect, it } from 'vitest';
import { instrumentSyncJob, metricsRegistry } from '../../src/config/metrics.js';

const job = { id: '1', name: 'sync-teams' } as Job;

async function runs(queue: string, result: string): Promise<number> {
  const metric = await metricsRegistry.getSingleMetric('sync_job_runs_total')?.get();
  const sample = metric?.values.find(
    (value) => value.labels.queue === queue && value.labels.result === result,
  );
  return sample?.value ?? 0;
}

async function durationCount(queue: string): Promise<number> {
  const metric = await metricsRegistry.getSingleMetric('sync_job_duration_seconds')?.get();
  const sample = metric?.values.find(
    (value) =>
      'metricName' in value &&
      value.metricName === 'sync_job_duration_seconds_count' &&
      value.labels.queue === queue,
  );
  return sample?.value ?? 0;
}

describe('instrumentSyncJob', () => {
  beforeEach(() => {
    metricsRegistry.resetMetrics();
  });

  it('counts a completed run and times it', async () => {
    const processor = instrumentSyncJob('sync-teams', async () => undefined);

    await processor(job);

    expect(await runs('sync-teams', 'completed')).toBe(1);
    expect(await runs('sync-teams', 'failed')).toBe(0);
    expect(await durationCount('sync-teams')).toBe(1);
  });

  it('counts a failed run, times it, and rethrows the same error', async () => {
    const error = new Error('upstream down');
    const processor = instrumentSyncJob('sync-matches', async () => {
      throw error;
    });

    await expect(processor(job)).rejects.toBe(error);

    expect(await runs('sync-matches', 'failed')).toBe(1);
    expect(await runs('sync-matches', 'completed')).toBe(0);
    expect(await durationCount('sync-matches')).toBe(1);
  });

  it('passes the job to the processor', async () => {
    let received: Job | undefined;
    const processor = instrumentSyncJob('sync-leagues', async (value) => {
      received = value;
    });

    await processor(job);

    expect(received).toBe(job);
  });
});
