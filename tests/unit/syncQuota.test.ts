import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FootballDataModule from '../../src/integrations/footballData.js';

vi.mock('../../src/config/index.js', () => ({
  config: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SYNC_LEAGUE_IDS: [2021, 2014, 2001],
    FOOTBALL_DATA_API_KEY: 'test',
    FOOTBALL_DATA_BASE_URL: 'https://api.football-data.org/v4',
  },
}));

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    league: { findMany: vi.fn() },
    match: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    team: { findFirst: vi.fn(), findMany: vi.fn() },
  },
}));

vi.mock('../../src/middleware/cache.js', () => ({
  invalidateCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/repositories/league.repository.js', () => ({
  leagueRepository: { upsertByExternalId: vi.fn().mockResolvedValue({ id: 'league-1' }) },
}));

vi.mock('../../src/repositories/team.repository.js', () => ({
  teamRepository: { upsertByExternalId: vi.fn().mockResolvedValue({ id: 'team-1' }) },
}));

vi.mock('../../src/config/socket.js', () => ({ getSocketIO: vi.fn() }));

vi.mock('../../src/integrations/footballData.js', async (importActual) => ({
  ...(await importActual<typeof FootballDataModule>()),
  footballData: {
    getCompetition: vi.fn(),
    getTeams: vi.fn(),
    getMatches: vi.fn(),
    getMatchesBetween: vi.fn(),
  },
}));

import { config } from '../../src/config/index.js';
import { prisma } from '../../src/config/database.js';
import { footballData, FootballDataRequestError } from '../../src/integrations/footballData.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { LIVE_KICKOFF_LOOKBACK_MS, livePollGate } from '../../src/services/livePollGate.js';
import { syncLeaguesService } from '../../src/services/syncLeagues.service.js';
import { syncLiveMatchesService } from '../../src/services/syncLiveMatches.service.js';
import { syncMatchesService } from '../../src/services/syncMatches.service.js';
import { syncTeamsService } from '../../src/services/syncTeams.service.js';
import { providerMatch } from './footballDataFixtures.js';

const NOW = new Date('2026-12-30T01:30:00Z');
const SKIPPED = { synced: 0, errors: 0, skipped: true };

function setLeagueIds(ids: number[]): void {
  (config as { SYNC_LEAGUE_IDS: number[] }).SYNC_LEAGUE_IDS = ids;
}

function requestCount(): number {
  return Object.values(footballData).reduce(
    (total, method) => total + vi.mocked(method).mock.calls.length,
    0,
  );
}

describe('sync quota', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    vi.clearAllMocks();
    setLeagueIds([2021, 2014, 2001]);
    livePollGate.clear();
    vi.mocked(prisma.match.updateMany).mockResolvedValue({ count: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('makes no request and no query when SYNC_LEAGUE_IDS is empty', async () => {
    setLeagueIds([]);

    await expect(syncLeaguesService.syncAll()).resolves.toEqual(SKIPPED);
    await expect(syncTeamsService.syncAll()).resolves.toEqual(SKIPPED);
    await expect(syncMatchesService.syncAll()).resolves.toEqual(SKIPPED);
    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual(SKIPPED);

    expect(requestCount()).toBe(0);
    expect(prisma.league.findMany).not.toHaveBeenCalled();
    expect(invalidateCache).not.toHaveBeenCalled();
  });

  it('makes one league request per configured id', async () => {
    vi.mocked(footballData.getCompetition).mockImplementation(async (id) => ({
      id,
      name: 'League',
      area: { name: 'Testland' },
      currentSeason: null,
    }));

    await syncLeaguesService.syncAll();

    expect(vi.mocked(footballData.getCompetition).mock.calls).toEqual([[2021], [2014], [2001]]);
    expect(requestCount()).toBe(3);
  });

  it('makes one team request and one match request per watched league that is stored', async () => {
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 2021 },
    ] as never);
    vi.mocked(prisma.team.findFirst).mockResolvedValue({ id: 'team-1' } as never);
    vi.mocked(prisma.team.findMany).mockResolvedValue([
      { id: 'home', externalId: 57 },
      { id: 'away', externalId: 61 },
    ] as never);
    vi.mocked(footballData.getTeams).mockResolvedValue([{ id: 57, name: 'Arsenal FC' }]);
    vi.mocked(footballData.getMatches).mockResolvedValue([]);

    await syncTeamsService.syncAll();
    await syncMatchesService.syncAll().catch(() => undefined);

    expect(footballData.getTeams).toHaveBeenCalledWith(2021);
    expect(footballData.getMatches).toHaveBeenCalledWith(2021);
    expect(requestCount()).toBe(2);
    for (const [args] of vi.mocked(prisma.league.findMany).mock.calls) {
      expect(args?.where).toEqual({ externalId: { in: [2021, 2014, 2001] } });
    }
  });

  it('skips teams and matches while none of the watched leagues is stored', async () => {
    vi.mocked(prisma.league.findMany).mockResolvedValue([]);

    await expect(syncTeamsService.syncAll()).resolves.toEqual(SKIPPED);
    await expect(syncMatchesService.syncAll()).resolves.toEqual(SKIPPED);

    expect(requestCount()).toBe(0);
  });

  describe('live matches', () => {
    beforeEach(() => {
      vi.mocked(prisma.league.findMany).mockResolvedValue([{ id: 'league-1' }] as never);
      vi.mocked(prisma.match.findFirst).mockResolvedValue({ id: 'candidate' } as never);
      vi.mocked(prisma.match.findMany).mockResolvedValue([]);
    });

    it('waits when the database has none of the watched leagues', async () => {
      vi.mocked(prisma.league.findMany).mockResolvedValue([]);

      await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
        ...SKIPPED,
        databaseChecked: true,
      });
      await expect(syncLiveMatchesService.syncLive()).resolves.toEqual(SKIPPED);

      expect(prisma.league.findMany).toHaveBeenCalledTimes(1);
      expect(requestCount()).toBe(0);
    });

    it('waits when nothing is live or about to start', async () => {
      vi.mocked(prisma.match.findFirst).mockResolvedValue(null);

      await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
        ...SKIPPED,
        databaseChecked: true,
      });
      await expect(syncLiveMatchesService.syncLive()).resolves.toEqual(SKIPPED);

      expect(prisma.match.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.match.findFirst).toHaveBeenCalledWith({
        where: {
          leagueId: { in: ['league-1'] },
          status: {
            in: [
              'LIVE',
              'IN_PLAY',
              'PAUSED',
              'EXTRA_TIME',
              'PENALTY_SHOOTOUT',
              'SUSPENDED',
              'SCHEDULED',
              'TIMED',
            ],
          },
          matchDate: {
            gte: new Date('2026-12-29T22:30:00Z'),
            lte: new Date('2026-12-30T01:45:00Z'),
          },
        },
        select: { id: true },
      });
      expect(requestCount()).toBe(0);
    });

    it('does not poll when the only match in the window is POSTPONED', async () => {
      vi.mocked(prisma.match.findFirst).mockResolvedValue(null);

      await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
        ...SKIPPED,
        databaseChecked: true,
      });

      expect(prisma.match.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: {
              in: [
                'LIVE',
                'IN_PLAY',
                'PAUSED',
                'EXTRA_TIME',
                'PENALTY_SHOOTOUT',
                'SUSPENDED',
                'SCHEDULED',
                'TIMED',
              ],
            },
          }),
        }),
      );
      expect(requestCount()).toBe(0);
    });

    it('finishes a LIVE match outside the kickoff window without a request', async () => {
      vi.mocked(prisma.match.updateMany).mockResolvedValue({ count: 1 });
      vi.mocked(prisma.match.findFirst).mockResolvedValue(null);

      await syncLiveMatchesService.syncLive();

      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: {
          leagueId: { in: ['league-1'] },
          status: { in: ['LIVE', 'IN_PLAY', 'EXTRA_TIME', 'PENALTY_SHOOTOUT'] },
          matchDate: { lt: new Date(NOW.getTime() - LIVE_KICKOFF_LOOKBACK_MS) },
        },
        data: { status: 'FINISHED' },
      });
      expect(invalidateCache).toHaveBeenCalledWith('matches:*');
      expect(requestCount()).toBe(0);
    });

    it('covers every live match with one request for the whole kickoff window', async () => {
      vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
        providerMatch({ id: 1, status: 'IN_PLAY' }),
        providerMatch({ id: 2, status: 'IN_PLAY', competition: 2014 }),
      ]);

      await syncLiveMatchesService.syncLive();
      await syncLiveMatchesService.syncLive();

      expect(requestCount()).toBe(2);
      expect(footballData.getMatchesBetween).toHaveBeenCalledWith(
        new Date('2026-12-29T22:30:00Z'),
        new Date('2026-12-30T01:45:00Z'),
      );
    });

    it('waits after an answer with no live match of a watched league', async () => {
      vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
        providerMatch({ id: 1, status: 'TIMED' }),
        providerMatch({ id: 2, status: 'IN_PLAY', competition: 2013 }),
      ]);

      await expect(syncLiveMatchesService.syncLive()).resolves.toMatchObject({ skipped: false });
      await expect(syncLiveMatchesService.syncLive()).resolves.toEqual(SKIPPED);

      expect(requestCount()).toBe(1);
    });

    it('waits after a refusal, but tries again after any other failure', async () => {
      vi.mocked(footballData.getMatchesBetween).mockRejectedValueOnce(new Error('timeout'));
      await expect(syncLiveMatchesService.syncLive()).rejects.toMatchObject({
        code: 'PROVIDER_ERROR',
      });

      vi.mocked(footballData.getMatchesBetween).mockRejectedValueOnce(
        new FootballDataRequestError(403, 'restricted'),
      );
      await expect(syncLiveMatchesService.syncLive()).rejects.toMatchObject({
        code: 'PROVIDER_REFUSED',
      });

      await expect(syncLiveMatchesService.syncLive()).resolves.toEqual(SKIPPED);
      expect(requestCount()).toBe(2);
    });
  });
});
