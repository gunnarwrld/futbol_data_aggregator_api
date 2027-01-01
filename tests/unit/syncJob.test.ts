import { UnrecoverableError } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncStatusRepository } from '../../src/repositories/syncStatus.repository.js';
import { SyncFailedError } from '../../src/services/syncFailure.js';
import { runSyncJob } from '../../src/services/syncJob.js';

vi.mock('../../src/repositories/syncStatus.repository.js', () => ({
  syncStatusRepository: { clearError: vi.fn(), recordSuccess: vi.fn(), recordFailure: vi.fn() },
}));

const NOW = new Date('2026-12-29T03:00:00Z');

describe('runSyncJob', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    vi.clearAllMocks();
    vi.mocked(syncStatusRepository.recordSuccess).mockResolvedValue();
    vi.mocked(syncStatusRepository.recordFailure).mockResolvedValue();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records the time and the counts of a successful sync', async () => {
    await runSyncJob('teams', async () => ({ synced: 20, errors: 1, skipped: false }));

    expect(syncStatusRepository.recordSuccess).toHaveBeenCalledWith('teams', NOW, {
      synced: 20,
      errors: 1,
    });
    expect(syncStatusRepository.recordFailure).not.toHaveBeenCalled();
  });

  it('records nothing when the sync was skipped', async () => {
    await runSyncJob('live-matches', async () => ({ synced: 0, errors: 0, skipped: true }));

    expect(syncStatusRepository.recordSuccess).not.toHaveBeenCalled();
    expect(syncStatusRepository.clearError).not.toHaveBeenCalled();
  });

  it('retries the live database check once and clears an error on a checked skip', async () => {
    vi.useFakeTimers();
    const sync = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue({
      synced: 0,
      errors: 0,
      skipped: true,
      databaseChecked: true,
    });
    const run = runSyncJob('live-matches', sync);
    await vi.advanceTimersByTimeAsync(1999);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(sync).toHaveBeenCalledTimes(2);
    expect(syncStatusRepository.clearError).toHaveBeenCalledWith('live-matches');
    expect(syncStatusRepository.recordSuccess).not.toHaveBeenCalled();
  });

  it('limits both the live retry and the failure write to two attempts', async () => {
    vi.useFakeTimers();
    const timeout = new Error('timeout');
    const sync = vi.fn().mockRejectedValue(timeout);
    vi.mocked(syncStatusRepository.recordFailure).mockRejectedValueOnce(timeout);
    const run = expect(runSyncJob('live-matches', sync)).rejects.toBe(timeout);
    await vi.runAllTimersAsync();
    await run;
    expect(sync).toHaveBeenCalledTimes(2);
    expect(syncStatusRepository.recordFailure).toHaveBeenCalledTimes(2);
  });

  it('never retries a provider timeout locally', async () => {
    const failure = new SyncFailedError(
      'live-matches',
      'PROVIDER_ERROR',
      { synced: 0, errors: 1 },
      new Error('timeout'),
    );
    const sync = vi.fn().mockRejectedValue(failure);
    await expect(runSyncJob('live-matches', sync)).rejects.toBe(failure);
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('fails the job without retries when the provider refuses', async () => {
    const refusal = new SyncFailedError('leagues', 'PROVIDER_REFUSED', { synced: 0, errors: 1 });

    await expect(runSyncJob('leagues', () => Promise.reject(refusal))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    expect(syncStatusRepository.recordFailure).toHaveBeenCalledWith(
      'leagues',
      NOW,
      'PROVIDER_REFUSED',
      { synced: 0, errors: 1 },
    );
  });

  it('lets BullMQ retry every other failure', async () => {
    const failure = new SyncFailedError('matches', 'PROVIDER_ERROR', { synced: 3, errors: 1 });
    const crash = new Error('database is asleep');

    await expect(runSyncJob('matches', () => Promise.reject(failure))).rejects.toBe(failure);
    await expect(runSyncJob('matches', () => Promise.reject(crash))).rejects.toBe(crash);

    expect(syncStatusRepository.recordFailure).toHaveBeenLastCalledWith(
      'matches',
      NOW,
      'INTERNAL_ERROR',
      { synced: 0, errors: 0 },
    );
  });

  it('keeps the outcome of the sync when the status itself cannot be stored', async () => {
    const failure = new SyncFailedError('matches', 'NOTHING_STORED', { synced: 0, errors: 9 });
    vi.mocked(syncStatusRepository.recordSuccess).mockRejectedValue(new Error('down'));
    vi.mocked(syncStatusRepository.recordFailure).mockRejectedValue(new Error('down'));

    await expect(
      runSyncJob('teams', async () => ({ synced: 1, errors: 0, skipped: false })),
    ).resolves.toBeUndefined();
    await expect(runSyncJob('teams', () => Promise.reject(failure))).rejects.toBe(failure);
  });
});
