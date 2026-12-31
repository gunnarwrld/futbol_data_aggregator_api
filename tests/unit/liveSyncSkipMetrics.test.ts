import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/index.js', () => ({
  config: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    SYNC_LEAGUE_IDS: [39, 140, 2],
    API_FOOTBALL_KEY: 'test',
    API_FOOTBALL_BASE_URL: 'https://v3.football.api-sports.io',
  },
}));

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    league: { findMany: vi.fn() },
    match: { findFirst: vi.fn(), updateMany: vi.fn() },
  },
}));

vi.mock('../../src/middleware/cache.js', () => ({
  invalidateCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/integrations/apiFootball.js', () => ({
  apiFootball: { get: vi.fn() },
  isApiFootballAuthOrQuotaError: () => false,
}));

import { config } from '../../src/config/index.js';
import { prisma } from '../../src/config/database.js';
import { LIVE_SYNC_SKIP_REASONS, metricsRegistry } from '../../src/config/metrics.js';
import { apiFootball } from '../../src/integrations/apiFootball.js';
import { livePollGate } from '../../src/services/livePollGate.js';
import { syncLiveMatchesService } from '../../src/services/syncLiveMatches.service.js';

async function skips(): Promise<Record<string, number>> {
  const metric = await metricsRegistry.getSingleMetric('live_sync_skipped_total')?.get();
  return Object.fromEntries(
    (metric?.values ?? []).map((value) => [String(value.labels.reason), value.value]),
  );
}

function setLeagueIds(ids: number[]): void {
  (config as { SYNC_LEAGUE_IDS: number[] }).SYNC_LEAGUE_IDS = ids;
}

describe('live sync skip metrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    metricsRegistry.resetMetrics();
    livePollGate.clear();
    setLeagueIds([39, 140, 2]);
    vi.mocked(prisma.league.findMany).mockResolvedValue([{ id: 'league-1' }] as never);
    vi.mocked(prisma.match.updateMany).mockResolvedValue({ count: 0 });
    vi.mocked(prisma.match.findFirst).mockResolvedValue(null);
  });

  it('uses a fixed set of reasons', () => {
    expect(LIVE_SYNC_SKIP_REASONS).toEqual(['empty_ids', 'backoff', 'no_leagues', 'no_candidate']);
  });

  it('counts empty_ids when SYNC_LEAGUE_IDS is empty', async () => {
    setLeagueIds([]);

    await expect(syncLiveMatchesService.syncLive()).resolves.toMatchObject({ skipped: true });

    expect(await skips()).toEqual({ empty_ids: 1 });
  });

  it('counts backoff while the poll gate is closed', async () => {
    livePollGate.backoff(60_000);

    await expect(syncLiveMatchesService.syncLive()).resolves.toMatchObject({ skipped: true });

    expect(await skips()).toEqual({ backoff: 1 });
  });

  it('counts no_leagues when no watched league is stored', async () => {
    vi.mocked(prisma.league.findMany).mockResolvedValue([]);

    await expect(syncLiveMatchesService.syncLive()).resolves.toMatchObject({ skipped: true });

    expect(await skips()).toEqual({ no_leagues: 1 });
  });

  it('counts no_candidate when no watched match is in the kickoff window', async () => {
    await expect(syncLiveMatchesService.syncLive()).resolves.toMatchObject({ skipped: true });

    expect(await skips()).toEqual({ no_candidate: 1 });
    // The idle backoff then turns the next tick into a backoff skip.
    await syncLiveMatchesService.syncLive();
    expect(await skips()).toEqual({ no_candidate: 1, backoff: 1 });
  });

  it('counts nothing when a request is made', async () => {
    vi.mocked(prisma.match.findFirst).mockResolvedValue({ id: 'm1' } as never);
    vi.mocked(apiFootball.get).mockResolvedValue({ response: [] } as Awaited<
      ReturnType<typeof apiFootball.get>
    >);

    await expect(syncLiveMatchesService.syncLive()).resolves.toMatchObject({ skipped: false });

    expect(await skips()).toEqual({});
  });
});
