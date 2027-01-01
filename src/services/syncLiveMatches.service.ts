import { footballData, isFootballDataRefusal } from '../integrations/footballData.js';
import {
  IN_PLAY_STATUSES,
  LIVE_POLL_STATUSES,
  parseProviderMatch,
  STALE_IN_PLAY_STATUSES,
  type ProviderMatch,
} from '../integrations/footballDataMatch.js';
import { invalidateCache } from '../middleware/cache.js';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { prisma } from '../config/database.js';
import { observeLiveSyncSkip } from '../config/metrics.js';
import { getSocketIO } from '../config/socket.js';
import {
  LIVE_EMPTY_CATALOG_BACKOFF_MS,
  LIVE_IDLE_BACKOFF_MS,
  LIVE_KICKOFF_LOOKAHEAD_MS,
  LIVE_KICKOFF_LOOKBACK_MS,
  LIVE_UPSTREAM_BACKOFF_MS,
  livePollGate,
} from './livePollGate.js';
import {
  providerFailureCode,
  SKIPPED_SYNC,
  SyncFailedError,
  type SyncCounts,
  type SyncResult,
} from './syncFailure.js';

import type { SetRetry } from './syncJob.js';

interface MatchUpdate {
  matchId: string;
  status: string;
  homeScore: number | null;
  awayScore: number | null;
}

function broadcast(update: MatchUpdate): void {
  try {
    const io = getSocketIO();
    io.to(`match:${update.matchId}`).emit('match:update', update);
    io.to('live-matches').emit('match:update', update);
  } catch (err) {
    logger.warn({ err, matchId: update.matchId }, 'Could not broadcast a score update');
  }
}

/** Store changed kickoffs and broadcast only score or status changes. */
async function storeChanges(matches: ProviderMatch[]): Promise<SyncCounts> {
  let synced = 0;
  let errors = 0;

  const storedMatches = await prisma.match.findMany({
    where: { externalId: { in: matches.map((match) => match.externalId) } },
    select: {
      id: true,
      externalId: true,
      matchDate: true,
      status: true,
      homeScore: true,
      awayScore: true,
    },
  });
  const storedByExternalId = new Map(storedMatches.map((match) => [match.externalId, match]));

  for (const { externalId, matchDate, status, homeScore, awayScore } of matches) {
    const stored = storedByExternalId.get(externalId);
    if (!stored) continue;

    const sameScoreAndStatus =
      stored.status === status && stored.homeScore === homeScore && stored.awayScore === awayScore;
    if (sameScoreAndStatus && stored.matchDate.getTime() === matchDate.getTime()) continue;

    try {
      await prisma.match.update({
        where: { id: stored.id },
        data: { matchDate, status, homeScore, awayScore },
      });
      synced++;
    } catch (err) {
      errors++;
      logger.error({ err, matchId: externalId }, 'Failed to store a live match');
      continue;
    }

    if (!sameScoreAndStatus) broadcast({ matchId: stored.id, status, homeScore, awayScore });
  }

  return { synced, errors };
}

/**
 * Live Match Sync Service.
 *
 * Refreshes scores and statuses around kickoff times with a single
 * `GET /matches?dateFrom=&dateTo=` request for all watched leagues. Scores on the free
 * plan are delayed, so this follows a match; it is not a real-time feed.
 *
 * No request is made when:
 * - `SYNC_LEAGUE_IDS` is empty
 * - a backoff window is open (idle, empty database, or a refusal)
 * - none of the watched leagues are stored yet
 * - no watched match is in play, paused, suspended, scheduled or timed inside the
 *   kickoff window. A postponed match does not qualify.
 *
 * A match is closed with the final score the provider reports. An in-play row older
 * than the kickoff window is set to `FINISHED` locally, so it cannot stay live for
 * hours when the provider stops answering. A paused or suspended row is left for the
 * 6-hour match sync.
 *
 * Schedule: every 5 minutes, with the skips above.
 */
export const syncLiveMatchesService = {
  /** @throws SyncFailedError when the provider could not be read. */
  async syncLive(setRetry?: SetRetry): Promise<SyncResult> {
    const leagueIds = config.SYNC_LEAGUE_IDS;

    if (leagueIds.length === 0) {
      observeLiveSyncSkip('empty_ids');
      logger.info('Skipping live match sync: SYNC_LEAGUE_IDS is empty');
      return SKIPPED_SYNC;
    }

    if (livePollGate.shouldSkip()) {
      observeLiveSyncSkip('backoff');
      logger.debug('Skipping live match sync: backoff window');
      return SKIPPED_SYNC;
    }

    const leagues = await prisma.league.findMany({
      where: { externalId: { in: leagueIds } },
      select: { id: true },
    });

    if (leagues.length === 0) {
      observeLiveSyncSkip('no_leagues');
      livePollGate.backoff(LIVE_EMPTY_CATALOG_BACKOFF_MS);
      logger.info('Skipping live match sync: watched leagues are not in the database');
      return { ...SKIPPED_SYNC, databaseChecked: true };
    }

    const now = Date.now();
    const windowStart = new Date(now - LIVE_KICKOFF_LOOKBACK_MS);
    const windowEnd = new Date(now + LIVE_KICKOFF_LOOKAHEAD_MS);
    const watchedLeagueIds = leagues.map((league) => league.id);

    const finishedStale = await prisma.match.updateMany({
      where: {
        leagueId: { in: watchedLeagueIds },
        status: { in: STALE_IN_PLAY_STATUSES },
        matchDate: { lt: windowStart },
      },
      data: { status: 'FINISHED' },
    });

    if (finishedStale.count > 0) {
      logger.info(
        { count: finishedStale.count },
        'Marked live matches past the kickoff window as finished',
      );
      await invalidateCache('matches:*');
    }

    const candidate = await prisma.match.findFirst({
      where: {
        leagueId: { in: watchedLeagueIds },
        status: { in: LIVE_POLL_STATUSES },
        matchDate: { gte: windowStart, lte: windowEnd },
      },
      select: { id: true },
    });

    if (!candidate) {
      observeLiveSyncSkip('no_candidate');
      livePollGate.backoff(LIVE_IDLE_BACKOFF_MS);
      logger.debug('Skipping live match sync: no watched match is live or about to start');
      return { ...SKIPPED_SYNC, databaseChecked: true };
    }

    logger.info({ leagueIds }, 'Starting live match sync');

    let items: unknown[];

    try {
      items = await footballData.getMatchesBetween(windowStart, windowEnd);
    } catch (err) {
      if (isFootballDataRefusal(err)) livePollGate.backoff(LIVE_UPSTREAM_BACKOFF_MS);
      throw new SyncFailedError(
        'live-matches',
        providerFailureCode(err),
        { synced: 0, errors: 1 },
        err,
      );
    }

    const parsed = items.map(parseProviderMatch);
    const watchedIds = new Set<number | undefined>(leagueIds);
    const matches = parsed.filter(
      (match): match is ProviderMatch => match !== null && watchedIds.has(match.competitionId),
    );
    const malformed = parsed.filter((match) => match === null).length;

    if (matches.some((match) => IN_PLAY_STATUSES.has(match.status))) {
      livePollGate.clear();
    } else {
      livePollGate.backoff(LIVE_IDLE_BACKOFF_MS);
    }

    // A database retry after the request must reuse this response, even during backoff.
    async function persist(): Promise<SyncResult> {
      const { synced, errors } = await storeChanges(matches);

      if (synced > 0) await invalidateCache('matches:*');

      logger.info(
        { matches: matches.length, synced, errors, malformed },
        'Live match sync finished',
      );

      return { synced, errors: errors + malformed, skipped: false };
    }
    setRetry?.(persist);
    return persist();
  },
};
