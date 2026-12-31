import { apiFootball, isApiFootballAuthOrQuotaError } from '../integrations/apiFootball.js';
import {
  apiFootballFixtureEventSchema,
  apiFootballFixtureSchema,
} from '../integrations/apiFootball.schemas.js';
import { invalidateCache } from '../middleware/cache.js';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { liveSyncSkippedTotal } from '../config/metrics.js';
import { prisma } from '../config/database.js';
import { getSocketIO } from '../config/socket.js';
import { type MatchEvent, MatchStatus } from '@prisma/client';
import { mapEventType, matchEventSourceKey } from './matchEvent.js';
import { createMatchStatusMapper } from './matchStatus.js';
import {
  LIVE_EMPTY_CATALOG_BACKOFF_MS,
  LIVE_IDLE_BACKOFF_MS,
  LIVE_KICKOFF_LOOKAHEAD_MS,
  LIVE_KICKOFF_LOOKBACK_MS,
  LIVE_UPSTREAM_BACKOFF_MS,
  livePollGate,
} from './livePollGate.js';
import {
  type ApiFootballFixture,
  type ApiFootballFixtureEvent,
  type ApiFootballResponse,
} from '../types/index.js';

/** Event fields that may change after the first report and are updated in place. */
type MutableEventFields = Pick<MatchEvent, 'playerId' | 'eventType' | 'detail' | 'playerName'>;

/** A stored event as sent to clients: every column except the internal `sourceKey`. */
type PublicMatchEvent = Omit<MatchEvent, 'sourceKey'>;

type EventWrite =
  | { outcome: 'created' | 'updated'; event: PublicMatchEvent }
  | { outcome: 'unchanged' };

function sameMutableFields(stored: MutableEventFields, next: MutableEventFields): boolean {
  return (
    stored.playerId === next.playerId &&
    stored.eventType === next.eventType &&
    stored.detail === next.detail &&
    stored.playerName === next.playerName
  );
}

/**
 * Store one upstream event, keyed by `(matchId, sourceKey)`.
 *
 * The insert is `INSERT ... ON CONFLICT DO NOTHING RETURNING`, so of two
 * workers syncing the same payload exactly one gets the row back and reports
 * `created`. A conflict means the event is already stored: its mutable fields
 * are then compared and, if they changed, written with a compare-and-set
 * `updateMany` that only matches the values read. Of two workers seeing the
 * same correction only one gets `count: 1` and reports `updated`.
 */
async function writeMatchEvent(data: Omit<MatchEvent, 'id' | 'createdAt'>): Promise<EventWrite> {
  const [created] = await prisma.matchEvent.createManyAndReturn({
    data: [data],
    skipDuplicates: true,
    omit: { sourceKey: true },
  });

  if (created) {
    return { outcome: 'created', event: created };
  }

  const stored = await prisma.matchEvent.findUnique({
    where: { matchId_sourceKey: { matchId: data.matchId, sourceKey: data.sourceKey } },
    omit: { sourceKey: true },
  });

  if (!stored) {
    // Events are never deleted by the sync, so the conflicting row should exist.
    throw new Error(`Match event ${data.sourceKey} conflicted on insert but was not found`);
  }

  const next: MutableEventFields = {
    playerId: data.playerId,
    eventType: data.eventType,
    detail: data.detail,
    playerName: data.playerName,
  };

  if (sameMutableFields(stored, next)) {
    return { outcome: 'unchanged' };
  }

  const { count } = await prisma.matchEvent.updateMany({
    where: {
      id: stored.id,
      playerId: stored.playerId,
      eventType: stored.eventType,
      detail: stored.detail,
      playerName: stored.playerName,
    },
    data: next,
  });

  // count 0: another worker applied a change first and reports it.
  return count === 1
    ? { outcome: 'updated', event: { ...stored, ...next } }
    : { outcome: 'unchanged' };
}

/**
 * Live Match Sync Service.
 *
 * Fetches currently live fixtures from API-Football and updates
 * scores, statuses, and match events in real time.
 *
 * The BullMQ scheduler ticks every 60 seconds. This method skips the
 * API-Football request when:
 * - `SYNC_LEAGUE_IDS` is empty
 * - a backoff window is open (idle, empty database, or 403/429)
 * - none of the watched leagues are stored yet
 * - no watched match is `LIVE`, `PAUSED` or `SCHEDULED` inside the kickoff
 *   window. `POSTPONED`, `CANCELLED`, `ABANDONED`, `AWARDED` and `FINISHED`
 *   matches never cause a request.
 *
 * Each skip increments `live_sync_skipped_total` with reason `empty_ids`,
 * `backoff`, `no_leagues` or `no_candidate`, in that order.
 *
 * A `LIVE` row whose kickoff is older than that window is not a reason to
 * call API-Football. `syncLive` only writes fixtures still in the live feed,
 * so those rows would otherwise stay `LIVE` until the 6-hour match sync.
 * They are set to `FINISHED` locally first. An empty live payload then cannot
 * keep spending a request every 10 minutes, including when that match sync
 * stops on HTTP 429. A `PAUSED` row past the window is left alone: a
 * suspended or interrupted match may resume, so only the 6-hour match sync
 * changes it. Outside the window it does not cause a request either.
 *
 * Each live fixture's status goes through `createMatchStatusMapper`, so a
 * fixture at half-time (`HT`) or suspended (`SUSP`) is stored as `PAUSED`.
 * Goals are stored as received; `null` stays `null`.
 *
 * Each fixture's events are stored once per match under `matchEventSourceKey`
 * (unique with `matchId` in the database) and broadcast as `match:event` only
 * by the worker whose insert created the row. A later change to a stored
 * event's type, detail or player is written in place and broadcast as
 * `match:event:updated`. Stored events missing from a later payload are kept.
 *
 * When a request is made, `live` is the watched ids joined with hyphens
 * (`live=39-140-2`), not `live=all`.
 *
 * API-Football endpoints:
 * - GET /fixtures?live={id-id-id}
 * - GET /fixtures/events?fixture={id}
 *
 * Schedule: Every 60 seconds, with the skips above
 */
export interface LiveSyncResult {
  updated: number;
  events: number;
  errors: number;
  skipped: boolean;
}

export const syncLiveMatchesService = {
  /**
   * Sync currently live matches for watched leagues, and their events.
   *
   * @returns Summary of sync results. `skipped` means no API-Football request was made.
   */
  async syncLive(): Promise<LiveSyncResult> {
    const leagueIds = config.SYNC_LEAGUE_IDS;

    if (leagueIds.length === 0) {
      liveSyncSkippedTotal.inc({ reason: 'empty_ids' });
      logger.info('Skipping live match sync — SYNC_LEAGUE_IDS is empty');
      return { updated: 0, events: 0, errors: 0, skipped: true };
    }

    if (livePollGate.shouldSkip()) {
      liveSyncSkippedTotal.inc({ reason: 'backoff' });
      logger.debug('Skipping live match sync — backoff window');
      return { updated: 0, events: 0, errors: 0, skipped: true };
    }

    const leagues = await prisma.league.findMany({
      where: { externalId: { in: leagueIds } },
      select: { id: true },
    });

    if (leagues.length === 0) {
      livePollGate.backoff(LIVE_EMPTY_CATALOG_BACKOFF_MS);
      liveSyncSkippedTotal.inc({ reason: 'no_leagues' });
      logger.info('Skipping live match sync — watched leagues are not in the database');
      return { updated: 0, events: 0, errors: 0, skipped: true };
    }

    const now = Date.now();
    const windowStart = new Date(now - LIVE_KICKOFF_LOOKBACK_MS);
    const windowEnd = new Date(now + LIVE_KICKOFF_LOOKAHEAD_MS);
    const watchedLeagueIds = leagues.map((league) => league.id);

    // Past the window a match cannot still be in progress. Close it here so
    // a stuck LIVE status cannot schedule another upstream request.
    const finishedStale = await prisma.match.updateMany({
      where: {
        leagueId: { in: watchedLeagueIds },
        status: MatchStatus.LIVE,
        matchDate: { lt: windowStart },
      },
      data: { status: MatchStatus.FINISHED },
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
        status: { in: [MatchStatus.LIVE, MatchStatus.PAUSED, MatchStatus.SCHEDULED] },
        matchDate: { gte: windowStart, lte: windowEnd },
      },
      select: { id: true },
    });

    if (!candidate) {
      livePollGate.backoff(LIVE_IDLE_BACKOFF_MS);
      liveSyncSkippedTotal.inc({ reason: 'no_candidate' });
      logger.debug('Skipping live match sync — no watched match is live or about to start');
      return { updated: 0, events: 0, errors: 0, skipped: true };
    }

    logger.info({ leagueIds }, 'Starting live match sync from API-Football');

    let response: ApiFootballResponse<ApiFootballFixture>;

    try {
      // No client retries on the live path: the 60 s scheduler is the retry,
      // a late score is stale anyway, and one tick stays well under 60 s.
      response = await apiFootball.get<ApiFootballFixture>(
        '/fixtures',
        { live: leagueIds.join('-') },
        { schema: apiFootballFixtureSchema, retries: 0 },
      );
    } catch (err) {
      if (isApiFootballAuthOrQuotaError(err)) {
        livePollGate.backoff(LIVE_UPSTREAM_BACKOFF_MS);
        logger.error({ err }, 'Stopping live match sync — API-Football returned 403 or 429');
      }

      throw err;
    }

    const watchedIds = new Set(leagueIds);
    const liveFixtures = response.response.filter((item) => watchedIds.has(item.league.id));
    // Fixtures that failed validation may belong to a watched match, so they
    // count as errors and never prove that nothing is live.
    const dropped = response.dropped ?? 0;

    if (liveFixtures.length === 0) {
      if (dropped > 0) {
        // Keep polling every tick so a recovered upstream is picked up at once.
        logger.warn({ dropped }, 'Live fixtures dropped by validation — not backing off');
        return { updated: 0, events: 0, errors: dropped, skipped: false };
      }

      livePollGate.backoff(LIVE_IDLE_BACKOFF_MS);
      logger.debug('No live fixtures found for watched leagues');
      return { updated: 0, events: 0, errors: 0, skipped: false };
    }

    livePollGate.clear();

    let updated = 0;
    let events = 0;
    let errors = dropped;
    const toMatchStatus = createMatchStatusMapper();

    for (const item of liveFixtures) {
      try {
        // Find the match in our database by externalId
        const existingMatch = await prisma.match.findUnique({
          where: { externalId: item.fixture.id },
          select: { id: true, homeScore: true, awayScore: true, status: true },
        });

        if (!existingMatch) {
          logger.debug(
            { fixtureId: item.fixture.id },
            'Live fixture not tracked in our database — skipping',
          );
          continue;
        }

        // The live feed also returns fixtures at half-time or suspended (PAUSED).
        // An unknown code keeps the stored status.
        const newStatus = toMatchStatus(item.fixture.status.short) ?? existingMatch.status;
        const newHomeScore = item.goals.home;
        const newAwayScore = item.goals.away;
        const hasScoreChanged =
          existingMatch.homeScore !== newHomeScore ||
          existingMatch.awayScore !== newAwayScore ||
          existingMatch.status !== newStatus;

        // Update score and status
        const updatedMatch = await prisma.match.update({
          where: { id: existingMatch.id },
          data: {
            status: newStatus,
            statusShort: item.fixture.status.short,
            homeScore: newHomeScore,
            awayScore: newAwayScore,
            penaltyHome: item.score?.penalty?.home ?? null,
            penaltyAway: item.score?.penalty?.away ?? null,
          },
        });

        // Broadcast score update if changed
        if (hasScoreChanged) {
          try {
            const io = getSocketIO();
            const payload = {
              matchId: updatedMatch.id,
              homeScore: newHomeScore,
              awayScore: newAwayScore,
              status: newStatus,
            };

            // Broadcast to specific match room
            io.to(`match:${updatedMatch.id}`).emit('match:update', payload);
            // Broadcast to global live matches room
            io.to('live-matches').emit('match:update', payload);

            logger.debug({ matchId: updatedMatch.id }, 'Broadcasted score update via Socket.io');
          } catch {
            logger.warn('Socket.io not initialized or failed to emit');
          }
        }

        updated++;

        // Fetch and sync match events (goals, cards, substitutions)
        try {
          // retries: 0 for the same reason as the live fixtures request above.
          const eventsResponse = await apiFootball.get<ApiFootballFixtureEvent>(
            '/fixtures/events',
            { fixture: item.fixture.id },
            { schema: apiFootballFixtureEventSchema, retries: 0 },
          );

          for (const event of eventsResponse.response) {
            try {
              // Resolve the team by externalId
              const team = await prisma.team.findUnique({
                where: { externalId: event.team.id },
                select: { id: true },
              });

              if (!team) continue;

              // Resolve the player by externalId (nullable)
              let playerId: string | null = null;
              if (event.player.id) {
                const player = await prisma.player.findUnique({
                  where: { externalId: event.player.id },
                  select: { id: true },
                });
                playerId = player?.id ?? null;
              }

              const result = await writeMatchEvent({
                matchId: existingMatch.id,
                teamId: team.id,
                sourceKey: matchEventSourceKey(event),
                minute: event.time.elapsed,
                extraMinute: event.time.extra,
                playerId,
                eventType: mapEventType(event.type, event.detail),
                detail: event.detail,
                playerName: event.player.name,
              });

              if (result.outcome === 'unchanged') continue;

              // A new event is broadcast once as match:event. A stored event
              // whose type, detail or player changed upstream (e.g. a goal
              // corrected to an own goal) is broadcast as match:event:updated
              // with the same payload shape, so clients can replace it by id.
              const eventName =
                result.outcome === 'created' ? 'match:event' : 'match:event:updated';
              try {
                const io = getSocketIO();
                io.to(`match:${existingMatch.id}`).emit(eventName, result.event);
                io.to('live-matches').emit(eventName, result.event);
              } catch {
                logger.warn('Socket.io not initialized or failed to emit');
              }

              if (result.outcome === 'created') events++;
            } catch (err) {
              logger.error(
                { err, fixtureId: item.fixture.id, event },
                'Failed to sync match event',
              );
              errors++;
            }
          }
        } catch (err) {
          if (isApiFootballAuthOrQuotaError(err)) {
            throw err;
          }

          logger.error(
            { err, fixtureId: item.fixture.id },
            'Failed to fetch events for live fixture',
          );
          errors++;
        }
      } catch (err) {
        if (isApiFootballAuthOrQuotaError(err)) {
          livePollGate.backoff(LIVE_UPSTREAM_BACKOFF_MS);
          logger.error(
            { err, fixtureId: item.fixture.id },
            'Stopping live match sync — API-Football returned 403 or 429',
          );
          throw err;
        }

        logger.error({ err, fixtureId: item.fixture.id }, 'Failed to sync live fixture');
        errors++;
      }
    }

    // Invalidate match and live match cache after sync
    await invalidateCache('matches:*');

    logger.info(
      { liveFixtures: liveFixtures.length, updated, events, errors },
      'Live match sync completed',
    );

    return { updated, events, errors, skipped: false };
  },
};
