import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/config/database.js';
import type * as FootballDataModule from '../../src/integrations/footballData.js';
import { footballData, FootballDataRequestError } from '../../src/integrations/footballData.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { teamRepository } from '../../src/repositories/team.repository.js';
import { syncTeamsService } from '../../src/services/syncTeams.service.js';

vi.mock('../../src/config/database.js', () => ({
  prisma: { league: { findMany: vi.fn() } },
  disconnectDatabase: vi.fn(),
}));

vi.mock('../../src/integrations/footballData.js', async (importActual) => ({
  ...(await importActual<typeof FootballDataModule>()),
  footballData: { getTeams: vi.fn() },
}));

vi.mock('../../src/repositories/team.repository.js', () => ({
  teamRepository: { upsertByExternalId: vi.fn() },
}));

vi.mock('../../src/middleware/cache.js', () => ({
  invalidateCache: vi.fn(),
  cacheMiddleware: vi.fn(),
}));

function storedLeagues(...externalIds: number[]): void {
  vi.mocked(prisma.league.findMany).mockResolvedValue(
    externalIds.map((externalId) => ({ externalId })) as never,
  );
}

describe('syncTeamsService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invalidateCache).mockResolvedValue();
    vi.mocked(teamRepository.upsertByExternalId).mockResolvedValue({} as never);
  });

  it('stores the three-letter code and the ground, with a fallback for each', async () => {
    storedLeagues(2021);
    vi.mocked(footballData.getTeams).mockResolvedValue([
      { id: 57, name: 'Arsenal FC', tla: 'ARS', venue: 'Emirates Stadium' },
      { id: 61, name: 'chelsea', tla: null, venue: null },
    ]);

    await expect(syncTeamsService.syncAll()).resolves.toEqual({
      synced: 2,
      errors: 0,
      skipped: false,
    });

    expect(footballData.getTeams).toHaveBeenCalledWith(2021);
    expect(teamRepository.upsertByExternalId).toHaveBeenCalledWith(57, {
      externalId: 57,
      name: 'Arsenal FC',
      shortName: 'ARS',
      stadium: 'Emirates Stadium',
    });
    expect(teamRepository.upsertByExternalId).toHaveBeenCalledWith(61, {
      externalId: 61,
      name: 'chelsea',
      shortName: 'CHE',
      stadium: 'Unknown',
    });
    expect(invalidateCache).toHaveBeenCalledWith('teams:*');
  });

  it('skips a malformed team and a failed write, and keeps the rest', async () => {
    storedLeagues(2021);
    vi.mocked(footballData.getTeams).mockResolvedValue([
      { id: null, name: 'No id' },
      { id: 1, name: 'Write fails' },
      { id: 2, name: 'Stored' },
    ]);
    vi.mocked(teamRepository.upsertByExternalId).mockRejectedValueOnce(new Error('write'));

    await expect(syncTeamsService.syncAll()).resolves.toEqual({
      synced: 1,
      errors: 2,
      skipped: false,
    });
  });

  it('goes on after a failed request, stops at a refusal, and fails either way', async () => {
    storedLeagues(2021, 2014, 2001);
    vi.mocked(footballData.getTeams)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new FootballDataRequestError(429, 'slow down'));

    await expect(syncTeamsService.syncAll()).rejects.toMatchObject({
      code: 'PROVIDER_REFUSED',
      synced: 0,
      errors: 2,
    });
    expect(footballData.getTeams).toHaveBeenCalledTimes(2);
    expect(invalidateCache).toHaveBeenCalledWith('teams:*');
  });
});
