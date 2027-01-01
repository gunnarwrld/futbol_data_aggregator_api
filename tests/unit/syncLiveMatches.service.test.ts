import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/config/database.js';
import { getSocketIO } from '../../src/config/socket.js';
import type * as FootballDataModule from '../../src/integrations/footballData.js';
import { footballData } from '../../src/integrations/footballData.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { livePollGate } from '../../src/services/livePollGate.js';
import { syncLiveMatchesService } from '../../src/services/syncLiveMatches.service.js';
import { runSyncJob } from '../../src/services/syncJob.js';
import { providerMatch } from './footballDataFixtures.js';

const emit = vi.fn();
const to = vi.fn(() => ({ emit }));

vi.mock('../../src/repositories/syncStatus.repository.js', () => ({
  syncStatusRepository: { recordSuccess: vi.fn(), recordFailure: vi.fn() },
}));

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    league: { findMany: vi.fn() },
    match: { findMany: vi.fn(), update: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  },
  disconnectDatabase: vi.fn(),
}));

vi.mock('../../src/integrations/footballData.js', async (importActual) => ({
  ...(await importActual<typeof FootballDataModule>()),
  footballData: { getMatchesBetween: vi.fn() },
}));

vi.mock('../../src/middleware/cache.js', () => ({
  invalidateCache: vi.fn(),
  cacheMiddleware: vi.fn(),
}));

vi.mock('../../src/config/socket.js', () => ({ getSocketIO: vi.fn() }));

function storedMatch(externalId: number, status: string, homeScore: number, awayScore: number) {
  return {
    matchDate: new Date('2026-12-26T15:00:00Z'),
    id: `match-${externalId}`,
    externalId,
    status,
    homeScore,
    awayScore,
  };
}

describe('syncLiveMatchesService', () => {
  beforeEach(() => {
    livePollGate.clear();
    vi.clearAllMocks();
    vi.mocked(prisma.league.findMany).mockResolvedValue([{ id: 'league-1' }] as never);
    vi.mocked(prisma.match.findFirst).mockResolvedValue({ id: 'candidate' } as never);
    vi.mocked(prisma.match.updateMany).mockResolvedValue({ count: 0 });
    vi.mocked(prisma.match.update).mockResolvedValue({} as never);
    vi.mocked(getSocketIO).mockReturnValue({ to } as never);
    vi.mocked(invalidateCache).mockResolvedValue();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses the provider response when the stored match lookup times out', async () => {
    vi.useFakeTimers();
    vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
      providerMatch({ id: 77, status: 'IN_PLAY' }),
    ]);
    vi.mocked(prisma.match.findMany)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue([]);
    const run = runSyncJob('live-matches', syncLiveMatchesService.syncLive);
    await vi.runAllTimersAsync();
    await run;
    expect(footballData.getMatchesBetween).toHaveBeenCalledTimes(1);
    expect(prisma.match.findMany).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached dates without broadcasting a date-only move', async () => {
    const utcDate = '2026-12-27T15:00:00Z';
    vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
      providerMatch({ id: 77, status: 'TIMED', utcDate }),
    ]);
    vi.mocked(prisma.match.findMany).mockResolvedValue([storedMatch(77, 'TIMED', 0, 0)] as never);
    await syncLiveMatchesService.syncLive();
    expect(prisma.match.update).toHaveBeenCalledWith({
      where: { id: 'match-77' },
      data: { matchDate: new Date(utcDate), status: 'TIMED', homeScore: 0, awayScore: 0 },
    });
    expect(invalidateCache).toHaveBeenCalledWith('matches:*');
    expect(emit).not.toHaveBeenCalled();
  });

  it('stores and broadcasts a new score', async () => {
    vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
      providerMatch({ id: 77, status: 'IN_PLAY', score: [1, 0] }),
    ]);
    vi.mocked(prisma.match.findMany).mockResolvedValue([
      storedMatch(77, 'SCHEDULED', 0, 0),
    ] as never);

    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
      synced: 1,
      errors: 0,
      skipped: false,
    });

    expect(prisma.match.update).toHaveBeenCalledWith({
      where: { id: 'match-77' },
      data: {
        matchDate: new Date('2026-12-26T15:00:00Z'),
        status: 'IN_PLAY',
        homeScore: 1,
        awayScore: 0,
      },
    });
    const update = { matchId: 'match-77', status: 'IN_PLAY', homeScore: 1, awayScore: 0 };
    expect(to.mock.calls).toEqual([['match:match-77'], ['live-matches']]);
    expect(emit.mock.calls).toEqual([
      ['match:update', update],
      ['match:update', update],
    ]);
    expect(invalidateCache).toHaveBeenCalledWith('matches:*');
  });

  it('closes a match with the final score the provider reports', async () => {
    vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
      providerMatch({ id: 77, status: 'FINISHED', score: [2, 1] }),
    ]);
    vi.mocked(prisma.match.findMany).mockResolvedValue([storedMatch(77, 'LIVE', 1, 1)] as never);

    await syncLiveMatchesService.syncLive();

    expect(prisma.match.update).toHaveBeenCalledWith({
      where: { id: 'match-77' },
      data: {
        matchDate: new Date('2026-12-26T15:00:00Z'),
        status: 'FINISHED',
        homeScore: 2,
        awayScore: 1,
      },
    });
    expect(emit).toHaveBeenCalledWith(
      'match:update',
      expect.objectContaining({ status: 'FINISHED', homeScore: 2, awayScore: 1 }),
    );
  });

  it('writes and broadcasts nothing when no score or status changed', async () => {
    vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
      providerMatch({ id: 77, status: 'PAUSED', score: [1, 0] }),
    ]);
    vi.mocked(prisma.match.findMany).mockResolvedValue([storedMatch(77, 'PAUSED', 1, 0)] as never);

    await expect(syncLiveMatchesService.syncLive()).resolves.toMatchObject({ synced: 0 });

    expect(prisma.match.update).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(invalidateCache).not.toHaveBeenCalled();
  });

  it('skips an unknown status and still stores a valid match', async () => {
    vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
      providerMatch({ id: 1, status: 'SOMETHING_NEW' }),
      providerMatch({ id: 2, status: 'IN_PLAY', score: [1, 0] }),
    ]);
    vi.mocked(prisma.match.findMany).mockResolvedValue([storedMatch(2, 'TIMED', 0, 0)] as never);

    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
      synced: 1,
      errors: 1,
      skipped: false,
    });
  });

  it('looks up only watched, well-formed matches', async () => {
    vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
      providerMatch({ id: 1, status: 'IN_PLAY' }),
      providerMatch({ id: 2, status: 'IN_PLAY', competition: 2013 }),
      { id: 'broken' },
    ]);
    vi.mocked(prisma.match.findMany).mockResolvedValue([]);

    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
      synced: 0,
      errors: 1,
      skipped: false,
    });

    expect(prisma.match.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { externalId: { in: [1] } } }),
    );
  });

  it('goes on when the socket is not ready or one write fails', async () => {
    vi.mocked(footballData.getMatchesBetween).mockResolvedValue([
      providerMatch({ id: 1, status: 'IN_PLAY', score: [1, 0] }),
      providerMatch({ id: 2, status: 'IN_PLAY', score: [0, 1] }),
    ]);
    vi.mocked(prisma.match.findMany).mockResolvedValue([
      storedMatch(1, 'LIVE', 0, 0),
      storedMatch(2, 'LIVE', 0, 0),
    ] as never);
    vi.mocked(prisma.match.update).mockRejectedValueOnce(new Error('deadlock'));
    vi.mocked(getSocketIO).mockImplementation(() => {
      throw new Error('socket not ready');
    });

    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
      synced: 1,
      errors: 1,
      skipped: false,
    });
  });
});
