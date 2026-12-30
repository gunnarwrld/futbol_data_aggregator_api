import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FootballDataModule from '../../src/integrations/footballData.js';
import { footballData, FootballDataRequestError } from '../../src/integrations/footballData.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { leagueRepository } from '../../src/repositories/league.repository.js';
import { syncLeaguesService } from '../../src/services/syncLeagues.service.js';

vi.mock('../../src/integrations/footballData.js', async (importActual) => ({
  ...(await importActual<typeof FootballDataModule>()),
  footballData: { getCompetition: vi.fn() },
}));

vi.mock('../../src/repositories/league.repository.js', () => ({
  leagueRepository: { upsertByExternalId: vi.fn() },
}));

vi.mock('../../src/middleware/cache.js', () => ({
  invalidateCache: vi.fn(),
  cacheMiddleware: vi.fn(),
}));

function competition(id: number, name: string, season: [string, string] | null) {
  return {
    id,
    name,
    area: { name: 'England' },
    currentSeason: season ? { startDate: season[0], endDate: season[1] } : null,
  };
}

describe('syncLeaguesService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invalidateCache).mockResolvedValue();
    vi.mocked(leagueRepository.upsertByExternalId).mockResolvedValue({} as never);
  });

  it('stores each competition with the years of its current season', async () => {
    vi.mocked(footballData.getCompetition)
      .mockResolvedValueOnce(competition(2021, 'Premier League', ['2026-08-21', '2027-05-30']))
      .mockResolvedValueOnce(competition(2014, 'Primera Division', ['2026-02-01', '2026-11-30']))
      .mockResolvedValueOnce(competition(2001, 'UEFA Champions League', null));

    await expect(syncLeaguesService.syncAll()).resolves.toEqual({
      synced: 3,
      errors: 0,
      skipped: false,
    });

    expect(leagueRepository.upsertByExternalId).toHaveBeenNthCalledWith(1, 2021, {
      externalId: 2021,
      name: 'Premier League',
      country: 'England',
      season: '2026/2027',
    });
    const seasons = vi
      .mocked(leagueRepository.upsertByExternalId)
      .mock.calls.map(([, data]) => data.season);
    expect(seasons).toEqual(['2026/2027', '2026', 'Unknown']);
    expect(invalidateCache).toHaveBeenCalledWith('leagues:*');
  });

  it('stores the other competitions and then fails when one request fails', async () => {
    vi.mocked(footballData.getCompetition)
      .mockResolvedValueOnce(competition(2021, 'Premier League', null))
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(competition(2001, 'UEFA Champions League', null));

    await expect(syncLeaguesService.syncAll()).rejects.toMatchObject({
      name: 'SyncFailedError',
      code: 'PROVIDER_ERROR',
      synced: 2,
      errors: 1,
    });
    expect(invalidateCache).toHaveBeenCalledWith('leagues:*');
  });

  it('stops at a refusal and fails, even when a competition was stored before it', async () => {
    vi.mocked(footballData.getCompetition)
      .mockResolvedValueOnce(competition(2021, 'Premier League', null))
      .mockRejectedValueOnce(new FootballDataRequestError(403, 'restricted'));

    await expect(syncLeaguesService.syncAll()).rejects.toMatchObject({
      code: 'PROVIDER_REFUSED',
      synced: 1,
      errors: 1,
    });
    expect(footballData.getCompetition).toHaveBeenCalledTimes(2);
  });

  it('fails when nothing could be written to the database', async () => {
    vi.mocked(footballData.getCompetition).mockResolvedValue(competition(2021, 'Any', null));
    vi.mocked(leagueRepository.upsertByExternalId).mockRejectedValue(new Error('write'));

    await expect(syncLeaguesService.syncAll()).rejects.toMatchObject({
      code: 'NOTHING_STORED',
      synced: 0,
      errors: 3,
    });
  });
});
