import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/config/database.js';
import { logger } from '../../src/config/logger.js';
import { apiFootball } from '../../src/integrations/apiFootball.js';
import { apiFootballFixtureSchema } from '../../src/integrations/apiFootball.schemas.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { syncMatchesService } from '../../src/services/syncMatches.service.js';

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    league: { findMany: vi.fn() },
    team: { findUnique: vi.fn() },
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
  penalty: { home: number | null; away: number | null } = { home: null, away: null },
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
    score: {
      halftime: { home: null, away: null },
      fulltime: { home: null, away: null },
      extratime: { home: null, away: null },
      penalty,
    },
  };
}

interface UpsertArg {
  create: {
    externalId: number;
    status: string;
    statusShort: string;
    homeScore: number | null;
    awayScore: number | null;
    penaltyHome: number | null;
    penaltyAway: number | null;
  };
  update: {
    status?: string;
    statusShort: string;
    homeScore: number | null;
    awayScore: number | null;
    penaltyHome: number | null;
    penaltyAway: number | null;
  };
}

function upsertArgs(): UpsertArg[] {
  return vi.mocked(prisma.match.upsert).mock.calls.map((call) => call[0] as unknown as UpsertArg);
}

describe('syncMatchesService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invalidateCache).mockResolvedValue();
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 94 },
    ] as Awaited<ReturnType<typeof prisma.league.findMany>>);
    vi.mocked(prisma.team.findUnique).mockImplementation(async (args) => {
      const externalId = (args as { where: { externalId: number } }).where.externalId;
      if (externalId === 404) return null;
      return { id: `team-${externalId}` } as Awaited<ReturnType<typeof prisma.team.findUnique>>;
    });
    vi.mocked(prisma.match.upsert).mockResolvedValue({} as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes provider statuses, skips unknown teams, and keeps null goals null', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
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

    expect(apiFootball.get).toHaveBeenCalledWith(
      '/fixtures',
      { league: 94, season: 2024 },
      { schema: apiFootballFixtureSchema },
    );
    expect(result).toEqual({ synced: 5, errors: 0 });
    const rows = upsertArgs().map(({ create }) => [
      create.externalId,
      create.status,
      create.statusShort,
      create.homeScore,
      create.awayScore,
    ]);
    expect(rows).toEqual([
      [1, 'SCHEDULED', 'NS', null, null],
      [2, 'LIVE', '1H', 1, 0],
      [3, 'FINISHED', 'FT', 2, 2],
      [4, 'CANCELLED', 'CANC', 0, 0],
      [5, 'SCHEDULED', 'ZZZ', 3, 1],
    ]);
    expect(upsertArgs()[0]?.update).toEqual(
      expect.objectContaining({ status: 'SCHEDULED', homeScore: null, awayScore: null }),
    );
    expect(invalidateCache).toHaveBeenCalledWith('matches:*');
  });

  it('stores the shoot-out score of a match decided on penalties', async () => {
    vi.mocked(apiFootball.get).mockResolvedValue({
      response: [
        fixture(7, 'PEN', 10, 20, { home: 1, away: 1 }, { home: 4, away: 3 }),
        fixture(8, 'FT', 10, 20, { home: 2, away: 0 }),
      ],
    } as Awaited<ReturnType<typeof apiFootball.get>>);

    await syncMatchesService.syncAll();

    const [pen, ft] = upsertArgs();
    expect(pen?.create).toEqual(
      expect.objectContaining({
        status: 'FINISHED',
        statusShort: 'PEN',
        homeScore: 1,
        awayScore: 1,
        penaltyHome: 4,
        penaltyAway: 3,
      }),
    );
    expect(pen?.update).toEqual(expect.objectContaining({ penaltyHome: 4, penaltyAway: 3 }));
    expect(ft?.create).toEqual(expect.objectContaining({ penaltyHome: null, penaltyAway: null }));
  });

  it('treats a fixture without a score block as having no shoot-out score', async () => {
    const { score: _score, ...withoutScore } = fixture(9, 'FT', 10, 20, { home: 1, away: 0 });
    vi.mocked(apiFootball.get).mockResolvedValue({
      response: [withoutScore],
    } as Awaited<ReturnType<typeof apiFootball.get>>);

    await syncMatchesService.syncAll();

    expect(upsertArgs()[0]?.create).toEqual(
      expect.objectContaining({ penaltyHome: null, penaltyAway: null }),
    );
  });

  it('creates an unknown status code as SCHEDULED, keeps the stored status on update, and warns once', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.mocked(apiFootball.get).mockResolvedValue({
      response: [
        fixture(10, 'ZZZ', 10, 20, { home: 3, away: 1 }),
        fixture(11, 'ZZZ', 10, 20, { home: null, away: null }),
      ],
    } as Awaited<ReturnType<typeof apiFootball.get>>);

    await expect(syncMatchesService.syncAll()).resolves.toEqual({ synced: 2, errors: 0 });

    const [first, second] = upsertArgs();
    expect(first?.create).toEqual(
      expect.objectContaining({ status: 'SCHEDULED', statusShort: 'ZZZ', homeScore: 3 }),
    );
    expect(first?.update.status).toBeUndefined();
    expect(first?.update).toEqual(expect.objectContaining({ statusShort: 'ZZZ', homeScore: 3 }));
    expect(second?.update.status).toBeUndefined();
    const unknownWarnings = warnSpy.mock.calls.filter(
      (call) => (call[0] as { statusShort?: string }).statusShort === 'ZZZ',
    );
    expect(unknownWarnings).toHaveLength(1);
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
    expect(apiFootball.get).toHaveBeenCalledWith(
      '/fixtures',
      {
        league: 94,
        season: 2024,
      },
      { schema: apiFootballFixtureSchema },
    );
  });
});
