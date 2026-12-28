import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/config/database.js';
import { logger } from '../../src/config/logger.js';
import { apiFootball } from '../../src/integrations/apiFootball.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { syncMatchesService } from '../../src/services/syncMatches.service.js';

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    league: { findMany: vi.fn() },
    team: { findMany: vi.fn(), findUnique: vi.fn() },
    match: { upsert: vi.fn() },
  },
  disconnectDatabase: vi.fn(),
}));

vi.mock('../../src/integrations/apiFootball.js', () => ({
  apiFootball: { get: vi.fn() },
  isApiFootballAuthOrQuotaError: () => false,
}));

vi.mock('../../src/middleware/cache.js', () => ({
  invalidateCache: vi.fn(),
  cacheMiddleware: vi.fn(),
}));

function fixture(
  id: number,
  status: string,
  home: number,
  away: number,
  goals: { home: number | null; away: number | null },
) {
  return {
    fixture: {
      id,
      referee: null,
      timezone: 'UTC',
      date: '2026-05-01T15:00:00+00:00',
      timestamp: 1,
      status: { long: status, short: status, elapsed: null },
    },
    league: {
      id: 94,
      name: 'Liga',
      country: 'Portugal',
      logo: '',
      flag: null,
      season: 2025,
      round: '1',
    },
    teams: {
      home: { id: home, name: 'Home', logo: '', winner: null },
      away: { id: away, name: 'Away', logo: '', winner: null },
    },
    goals,
  };
}

describe('syncMatchesService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invalidateCache).mockResolvedValue();
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 94 },
    ] as Awaited<ReturnType<typeof prisma.league.findMany>>);
    vi.mocked(prisma.team.findMany).mockImplementation(async (args) => {
      const ids = (args as { where: { externalId: { in: number[] } } }).where.externalId.in;
      return ids
        .filter((externalId) => externalId !== 404)
        .map((externalId) => ({
          id: `team-${externalId}`,
          externalId,
        })) as Awaited<ReturnType<typeof prisma.team.findMany>>;
    });
    vi.mocked(prisma.match.upsert).mockResolvedValue({} as never);
  });

  it('normalizes provider statuses, skips unknown teams, and stores null goals as zero', async () => {
    const warn = vi.spyOn(logger, 'warn');
    vi.mocked(apiFootball.get).mockResolvedValue({
      response: [
        fixture(1, 'NS', 10, 20, { home: null, away: null }),
        fixture(2, '1H', 10, 20, { home: 1, away: 0 }),
        fixture(3, 'FT', 10, 20, { home: 2, away: 2 }),
        fixture(4, 'CANC', 10, 20, { home: 0, away: 0 }),
        fixture(5, 'ZZZ', 10, 20, { home: 3, away: 1 }),
        fixture(6, 'LIVE', 10, 404, { home: 1, away: 1 }),
      ],
    } as Awaited<ReturnType<typeof apiFootball.get>>);

    const result = await syncMatchesService.syncAll();

    expect(apiFootball.get).toHaveBeenCalledWith('/fixtures', { league: 94, season: 2024 });
    expect(prisma.team.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.team.findMany).toHaveBeenCalledWith({
      where: { externalId: { in: [10, 20, 404] } },
      select: { id: true, externalId: true },
    });
    expect(prisma.team.findUnique).not.toHaveBeenCalled();
    expect(result).toEqual({ synced: 5, errors: 0 });
    const statuses = vi.mocked(prisma.match.upsert).mock.calls.map((call) => {
      const arg = call[0] as { create: { externalId: number; status: string; homeScore: number } };
      return [arg.create.externalId, arg.create.status, arg.create.homeScore];
    });
    expect(statuses).toEqual([
      [1, 'SCHEDULED', 0],
      [2, 'LIVE', 1],
      [3, 'FINISHED', 2],
      [4, 'FINISHED', 0],
      [5, 'SCHEDULED', 3],
    ]);
    expect(warn).toHaveBeenCalledWith(
      {
        fixtureId: 6,
        homeExternalId: 10,
        awayExternalId: 404,
      },
      'Skipping fixture — team(s) not found in database. Sync teams first.',
    );
    expect(invalidateCache).toHaveBeenCalledWith('matches:*');
    warn.mockRestore();
  });

  it('loads teams once per league response instead of once per fixture', async () => {
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 94 },
      { id: 'league-2', externalId: 95 },
    ] as Awaited<ReturnType<typeof prisma.league.findMany>>);
    vi.mocked(apiFootball.get)
      .mockResolvedValueOnce({
        response: [
          fixture(1, 'NS', 10, 20, { home: 0, away: 0 }),
          fixture(2, 'NS', 10, 30, { home: 0, away: 0 }),
        ],
      } as Awaited<ReturnType<typeof apiFootball.get>>)
      .mockResolvedValueOnce({
        response: [fixture(3, 'NS', 40, 50, { home: 0, away: 0 })],
      } as Awaited<ReturnType<typeof apiFootball.get>>);

    const result = await syncMatchesService.syncAll();

    expect(result).toEqual({ synced: 3, errors: 0 });
    expect(prisma.team.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.team.findMany).toHaveBeenNthCalledWith(1, {
      where: { externalId: { in: [10, 20, 30] } },
      select: { id: true, externalId: true },
    });
    expect(prisma.team.findMany).toHaveBeenNthCalledWith(2, {
      where: { externalId: { in: [40, 50] } },
      select: { id: true, externalId: true },
    });
    expect(prisma.team.findUnique).not.toHaveBeenCalled();
  });

  it('skips malformed fixtures and still upserts the valid ones with one team query', async () => {
    const error = vi.spyOn(logger, 'error');
    const missingAway = fixture(2, 'NS', 30, 40, { home: 0, away: 0 }) as unknown as {
      teams: { away?: unknown };
    };
    delete missingAway.teams.away;
    const nullFixture = { ...fixture(4, 'NS', 50, 60, { home: 0, away: 0 }), fixture: null };
    const outOfRangeTeam = fixture(5, 'NS', 2_147_483_648, 20, { home: 0, away: 0 });
    const fractionalTeam = fixture(6, 'NS', 10, 1.5, { home: 0, away: 0 });
    vi.mocked(apiFootball.get).mockResolvedValue({
      response: [
        fixture(1, 'NS', 10, 20, { home: 0, away: 0 }),
        missingAway,
        nullFixture,
        outOfRangeTeam,
        fractionalTeam,
        fixture(3, 'FT', 20, 10, { home: 1, away: 2 }),
      ],
    } as unknown as Awaited<ReturnType<typeof apiFootball.get>>);

    const result = await syncMatchesService.syncAll();

    expect(result).toEqual({ synced: 2, errors: 4 });
    expect(prisma.team.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.team.findMany).toHaveBeenCalledWith({
      where: { externalId: { in: [10, 20] } },
      select: { id: true, externalId: true },
    });
    const upserted = vi
      .mocked(prisma.match.upsert)
      .mock.calls.map((call) => (call[0] as { create: { externalId: number } }).create.externalId);
    expect(upserted).toEqual([1, 3]);
    const teamMessage =
      'Skipping fixture — missing or invalid home or away team in provider response';
    expect(error).toHaveBeenCalledWith({ fixtureId: 2 }, teamMessage);
    expect(error).toHaveBeenCalledWith(
      { fixtureId: undefined },
      'Skipping fixture — missing or invalid fixture metadata in provider response',
    );
    expect(error).toHaveBeenCalledWith({ fixtureId: 5 }, teamMessage);
    expect(error).toHaveBeenCalledWith({ fixtureId: 6 }, teamMessage);
    expect(error).not.toHaveBeenCalledWith(
      expect.objectContaining({ leagueExternalId: 94 }),
      'Failed to fetch fixtures for league',
    );
    error.mockRestore();
  });

  it('counts a provider failure for a league and a failed upsert separately', async () => {
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 94 },
      { id: 'league-2', externalId: 95 },
    ] as Awaited<ReturnType<typeof prisma.league.findMany>>);
    vi.mocked(apiFootball.get)
      .mockResolvedValueOnce({
        response: [fixture(8, 'HT', 10, 20, { home: 0, away: 0 })],
      } as Awaited<ReturnType<typeof apiFootball.get>>)
      .mockRejectedValueOnce(new Error('down'));
    vi.mocked(prisma.match.upsert).mockRejectedValue(new Error('conflict'));

    await expect(syncMatchesService.syncAll()).resolves.toEqual({ synced: 0, errors: 2 });
    expect(apiFootball.get).toHaveBeenCalledWith('/fixtures', {
      league: 94,
      season: 2024,
    });
  });
});
