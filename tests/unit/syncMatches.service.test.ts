import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/config/database.js';
import { logger } from '../../src/config/logger.js';
import type * as FootballDataModule from '../../src/integrations/footballData.js';
import { footballData, FootballDataRequestError } from '../../src/integrations/footballData.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { syncMatchesService } from '../../src/services/syncMatches.service.js';
import { providerMatch } from './footballDataFixtures.js';

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    league: { findMany: vi.fn() },
    team: { findFirst: vi.fn(), findMany: vi.fn() },
    match: { upsert: vi.fn() },
  },
  disconnectDatabase: vi.fn(),
}));

vi.mock('../../src/integrations/footballData.js', async (importActual) => ({
  ...(await importActual<typeof FootballDataModule>()),
  footballData: { getMatches: vi.fn() },
}));

vi.mock('../../src/middleware/cache.js', () => ({
  invalidateCache: vi.fn(),
  cacheMiddleware: vi.fn(),
}));

const UNKNOWN_TEAM = 404;

function upsertedIds(): number[] {
  return vi
    .mocked(prisma.match.upsert)
    .mock.calls.map((call) => (call[0] as { create: { externalId: number } }).create.externalId);
}

describe('syncMatchesService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invalidateCache).mockResolvedValue();
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 2021 },
    ] as never);
    vi.mocked(prisma.team.findMany).mockImplementation((async (args: {
      where: { externalId: { in: number[] } };
    }) =>
      args.where.externalId.in
        .filter((externalId) => externalId !== UNKNOWN_TEAM)
        .map((externalId) => ({ id: `team-${externalId}`, externalId }))) as never);
    vi.mocked(prisma.team.findFirst).mockResolvedValue({ id: 'team-57' } as never);
    vi.mocked(prisma.match.upsert).mockResolvedValue({} as never);
  });

  it('makes no request while no synced team is stored, because no match could be stored', async () => {
    vi.mocked(prisma.team.findFirst).mockResolvedValue(null);

    await expect(syncMatchesService.syncAll()).resolves.toEqual({
      synced: 0,
      errors: 0,
      skipped: true,
    });

    expect(footballData.getMatches).not.toHaveBeenCalled();
  });

  it('stores a match against its league and teams', async () => {
    vi.mocked(footballData.getMatches).mockResolvedValue([
      providerMatch({ id: 7, home: 57, away: 61, status: 'FINISHED', score: [2, 1] }),
    ]);

    await expect(syncMatchesService.syncAll()).resolves.toEqual({
      synced: 1,
      errors: 0,
      skipped: false,
    });

    const result = { status: 'FINISHED', homeScore: 2, awayScore: 1 };
    const matchDate = new Date('2026-12-26T15:00:00Z');
    expect(footballData.getMatches).toHaveBeenCalledWith(2021);
    expect(prisma.match.upsert).toHaveBeenCalledWith({
      where: { externalId: 7 },
      create: {
        externalId: 7,
        leagueId: 'league-1',
        homeTeamId: 'team-57',
        awayTeamId: 'team-61',
        matchDate,
        ...result,
      },
      update: { homeTeamId: 'team-57', awayTeamId: 'team-61', matchDate, ...result },
    });
    expect(invalidateCache).toHaveBeenCalledWith('matches:*');
  });

  it('loads the teams once per competition, not once per match', async () => {
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 2021 },
      { id: 'league-2', externalId: 2014 },
    ] as never);
    vi.mocked(footballData.getMatches)
      .mockResolvedValueOnce([
        providerMatch({ id: 1, home: 10, away: 20 }),
        providerMatch({ id: 2, home: 10, away: 30 }),
      ])
      .mockResolvedValueOnce([providerMatch({ id: 3, home: 40, away: 50 })]);

    await expect(syncMatchesService.syncAll()).resolves.toMatchObject({ synced: 3, errors: 0 });

    const lookups = vi
      .mocked(prisma.team.findMany)
      .mock.calls.map((call) => (call[0] as { where: unknown }).where);
    expect(lookups).toEqual([
      { externalId: { in: [10, 20, 30] } },
      { externalId: { in: [40, 50] } },
    ]);
  });

  it('skips undecided teams quietly, unknown teams with a warning, malformed ones as errors', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.mocked(footballData.getMatches).mockResolvedValue([
      providerMatch({ id: 1 }),
      providerMatch({ id: 2, home: null, away: null, status: 'TIMED' }),
      providerMatch({ id: 3, away: UNKNOWN_TEAM }),
      { id: 4 },
      providerMatch({ id: 5 }),
    ]);

    await expect(syncMatchesService.syncAll()).resolves.toMatchObject({ synced: 2, errors: 1 });

    expect(upsertedIds()).toEqual([1, 5]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      { matchId: 3, homeExternalId: 57, awayExternalId: UNKNOWN_TEAM },
      'Skipping match: a team is not in the database yet',
    );
    warn.mockRestore();
  });

  it('counts a failed write and a failed request, stores the rest, and fails the sync', async () => {
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 2021 },
      { id: 'league-2', externalId: 2014 },
    ] as never);
    vi.mocked(footballData.getMatches)
      .mockResolvedValueOnce([providerMatch({ id: 1 }), providerMatch({ id: 2 })])
      .mockRejectedValueOnce(new Error('down'));
    vi.mocked(prisma.match.upsert).mockRejectedValueOnce(new Error('conflict'));

    await expect(syncMatchesService.syncAll()).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      synced: 1,
      errors: 2,
    });
    expect(invalidateCache).toHaveBeenCalledWith('matches:*');
  });

  it('fails when the teams are missing and no match can be stored', async () => {
    vi.mocked(prisma.team.findMany).mockResolvedValue([]);
    vi.mocked(footballData.getMatches).mockResolvedValue([providerMatch({ id: 1 })]);

    await expect(syncMatchesService.syncAll()).rejects.toMatchObject({ code: 'NOTHING_STORED' });
  });

  it('skips a match with an unknown status and stores the valid one', async () => {
    vi.mocked(footballData.getMatches).mockResolvedValue([
      providerMatch({ id: 1, status: 'SOMETHING_NEW' }),
      providerMatch({ id: 2, status: 'FINISHED', score: [2, 1] }),
    ]);

    await expect(syncMatchesService.syncAll()).resolves.toMatchObject({ synced: 1, errors: 1 });
    expect(upsertedIds()).toEqual([2]);
  });

  it('stops at a refusal', async () => {
    vi.mocked(prisma.league.findMany).mockResolvedValue([
      { id: 'league-1', externalId: 2021 },
      { id: 'league-2', externalId: 2014 },
    ] as never);
    vi.mocked(footballData.getMatches).mockRejectedValue(
      new FootballDataRequestError(400, 'Your API token is invalid.'),
    );

    await expect(syncMatchesService.syncAll()).rejects.toMatchObject({
      code: 'PROVIDER_REFUSED',
      errors: 1,
    });
    expect(footballData.getMatches).toHaveBeenCalledTimes(1);
  });
});
