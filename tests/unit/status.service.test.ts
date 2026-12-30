import { beforeEach, describe, expect, it, vi } from 'vitest';
import { syncStatusRepository } from '../../src/repositories/syncStatus.repository.js';
import { statusService } from '../../src/services/status.service.js';

vi.mock('../../src/repositories/syncStatus.repository.js', () => ({
  syncStatusRepository: { findAll: vi.fn() },
}));

const NOW = new Date('2026-12-29T12:00:00Z');
const HOUR_MS = 60 * 60 * 1000;

function row(job: string, successAgeHours: number, lastError: string | null = null) {
  const at = new Date(NOW.getTime() - successAgeHours * HOUR_MS);
  return { job, lastAttemptAt: at, lastSuccessAt: at, lastError, synced: 3, errors: 0 };
}

describe('statusService', () => {
  beforeEach(() => {
    vi.mocked(syncStatusRepository.findAll).mockReset();
  });

  it('names the data source with the credit its free plan asks for', async () => {
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([]);

    const { source } = await statusService.getStatus(NOW);

    expect(source.attribution).toBe('Football data provided by the Football-Data.org API');
    expect(source.url).toBe('https://www.football-data.org');
  });

  it('lists every job as stale before the first sync', async () => {
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([]);

    const status = await statusService.getStatus(NOW);

    expect(status.upToDate).toBe(false);
    expect(status.jobs.map((job) => [job.job, job.lastSuccessAt, job.stale])).toEqual([
      ['leagues', null, true],
      ['teams', null, true],
      ['matches', null, true],
      ['live-matches', null, false],
    ]);
  });

  it('is up to date while each job succeeded within two of its intervals', async () => {
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([
      row('leagues', 48),
      row('teams', 48),
      row('matches', 12),
      row('live-matches', 500),
    ]);

    const status = await statusService.getStatus(NOW);

    expect(status.upToDate).toBe(true);
    expect(status.jobs.some((job) => job.stale)).toBe(false);
  });

  it('turns stale when syncs stop succeeding', async () => {
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([
      row('leagues', 50),
      row('teams', 2),
      row('matches', 14),
    ]);

    const status = await statusService.getStatus(NOW);

    expect(status.upToDate).toBe(false);
    expect(status.jobs.filter((job) => job.stale).map((job) => job.job)).toEqual([
      'leagues',
      'matches',
    ]);
  });

  it('is not up to date after a failed attempt, even with a recent success', async () => {
    vi.mocked(syncStatusRepository.findAll).mockResolvedValue([
      row('leagues', 1, 'PROVIDER_REFUSED'),
      row('teams', 1),
      row('matches', 1),
    ]);

    await expect(statusService.getStatus(NOW)).resolves.toMatchObject({ upToDate: false });
  });
});
