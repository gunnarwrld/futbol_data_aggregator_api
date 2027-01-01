import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { syncStatusRepository } from '../../src/repositories/syncStatus.repository.js';

interface JobStatus {
  job: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

async function jobStatus(job: string): Promise<JobStatus | undefined> {
  const response = await request(app).get('/api/v1/status');
  expect(response.status).toBe(200);
  return (response.body.data.jobs as JobStatus[]).find((entry) => entry.job === job);
}

describe('status API', () => {
  it('is public and reports that nothing has synced yet', async () => {
    const response = await request(app).get('/api/v1/status');

    expect(response.status).toBe(200);
    expect(response.body.data.upToDate).toBe(false);
    expect(response.body.data.source.attribution).toContain('Football-Data.org');
    expect(response.body.data.jobs).toHaveLength(4);
  });

  it('keeps the date of the last good sync when a later one fails, and clears the error after', async () => {
    const good = new Date(Date.now() - 60_000);
    const bad = new Date(Date.now() - 30_000);
    const goodAgain = new Date();

    await syncStatusRepository.recordSuccess('leagues', good, { synced: 3, errors: 0 });
    await syncStatusRepository.recordFailure('leagues', bad, 'PROVIDER_REFUSED', {
      synced: 0,
      errors: 1,
    });

    expect(await jobStatus('leagues')).toMatchObject({
      lastAttemptAt: bad.toISOString(),
      lastSuccessAt: good.toISOString(),
      lastError: 'PROVIDER_REFUSED',
    });

    await syncStatusRepository.recordSuccess('leagues', goodAgain, { synced: 3, errors: 0 });

    expect(await jobStatus('leagues')).toMatchObject({
      lastSuccessAt: goodAgain.toISOString(),
      lastError: null,
    });
  });

  it('clears a live error without changing the last refresh', async () => {
    const at = new Date(Date.now() - 60_000);
    for (const job of ['leagues', 'teams', 'matches', 'live-matches'] as const) {
      await syncStatusRepository.recordSuccess(job, at, { synced: 1, errors: 0 });
    }
    await syncStatusRepository.recordFailure('live-matches', new Date(), 'INTERNAL_ERROR', {
      synced: 0,
      errors: 0,
    });
    expect((await request(app).get('/api/v1/status')).body.data.upToDate).toBe(false);
    await syncStatusRepository.clearError('live-matches');
    expect(await jobStatus('live-matches')).toMatchObject({
      lastError: null,
      lastSuccessAt: at.toISOString(),
    });
    expect((await request(app).get('/api/v1/status')).body.data.upToDate).toBe(true);
  });

  it('records a first attempt that fails', async () => {
    await syncStatusRepository.recordFailure('teams', new Date(), 'PROVIDER_ERROR', {
      synced: 0,
      errors: 3,
    });

    expect(await jobStatus('teams')).toMatchObject({
      lastSuccessAt: null,
      lastError: 'PROVIDER_ERROR',
    });
  });
});
