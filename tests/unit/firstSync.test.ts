import { beforeEach, describe, expect, it, vi } from 'vitest';
import { syncStatusRepository } from '../../src/repositories/syncStatus.repository.js';
import { enqueueFirstSync } from '../../src/services/firstSync.js';

vi.mock('../../src/repositories/syncStatus.repository.js', () => ({
  syncStatusRepository: { findAll: vi.fn() },
}));

const queues = {
  leagues: { add: vi.fn() },
  teams: { add: vi.fn() },
  matches: { add: vi.fn() },
};

function row(job: string, lastSuccessAt: Date | null) {
  return { job, lastAttemptAt: new Date(), lastSuccessAt, lastError: null, synced: 1, errors: 0 };
}

describe('enqueueFirstSync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs leagues, teams and matches in that order on a database that never synced', async () => {
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([row('leagues', null)]);

    await expect(enqueueFirstSync(queues)).resolves.toBe(true);

    expect(queues.leagues.add).toHaveBeenCalledWith('sync-leagues', {}, expect.anything());
    const delays = [queues.leagues, queues.teams, queues.matches].map(
      (queue) => (queue.add.mock.calls[0] as [string, object, { delay: number }])[2].delay,
    );
    expect(delays).toEqual([0, 60_000, 120_000]);
  });

  it('uses fixed job ids, so a restart or a second instance does not add them again', async () => {
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([]);

    await enqueueFirstSync(queues);

    expect(queues.matches.add).toHaveBeenCalledWith(
      'sync-matches',
      {},
      expect.objectContaining({ jobId: 'first-sync-matches' }),
    );
  });

  it('frees the job id when the job ends, so the next start tries again after a failure', async () => {
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([]);

    await enqueueFirstSync(queues);

    // BullMQ ignores a new job whose id it still remembers, and it keeps failed jobs for a day.
    expect(queues.leagues.add).toHaveBeenCalledWith(
      'sync-leagues',
      {},
      expect.objectContaining({ removeOnComplete: true, removeOnFail: true }),
    );
  });

  it('does nothing once every job has succeeded', async () => {
    const at = new Date();
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([
      row('leagues', at),
      row('teams', at),
      row('matches', at),
    ]);

    await expect(enqueueFirstSync(queues)).resolves.toBe(false);

    expect(queues.leagues.add).not.toHaveBeenCalled();
  });
});
