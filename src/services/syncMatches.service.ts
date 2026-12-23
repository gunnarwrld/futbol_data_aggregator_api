import { apiFootball, isApiFootballAuthOrQuotaError } from '../integrations/apiFootball.js';
import { invalidateCache } from '../middleware/cache.js';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { prisma } from '../config/database.js';
import { type ApiFootballFixture } from '../types/index.js';

/**
 * API-Football fixture status → our schema status mapping.
 *
 * API-Football uses short codes like "NS", "1H", "FT".
 * We normalize these to our three canonical statuses.
 */
const STATUS_MAP: Record<string, string> = {
  // Not started
  TBD: 'SCHEDULED',
  NS: 'SCHEDULED',
  // In progress
  '1H': 'LIVE',
  HT: 'LIVE',
  '2H': 'LIVE',
  ET: 'LIVE',
  BT: 'LIVE',
  P: 'LIVE',
  SUSP: 'LIVE',
  INT: 'LIVE',
  LIVE: 'LIVE',
  // Finished
  FT: 'FINISHED',
  AET: 'FINISHED',
  PEN: 'FINISHED',
  // Cancelled / Postponed
  PST: 'SCHEDULED',
  CANC: 'FINISHED',
  ABD: 'FINISHED',
  AWD: 'FINISHED',
  WO: 'FINISHED',
};

interface ProviderFixtureShape {
  fixture?: { id?: unknown; date?: unknown; status?: { short?: unknown } | null } | null;
  teams?: { home?: { id?: unknown } | null; away?: { id?: unknown } | null } | null;
}

/** Largest value of a PostgreSQL `integer`, the column type behind Prisma `Int`. */
const MAX_INT4 = 2_147_483_647;

/** True for an ID that fits the Prisma `Int` columns used for external IDs. */
function isExternalId(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_INT4;
}

/** Fixture ID for logs; never throws on a malformed provider item. */
function fixtureIdOf(item: unknown): unknown {
  return (item as ProviderFixtureShape | null | undefined)?.fixture?.id;
}

/** Why a provider fixture cannot be synced, or null when its shape is usable. */
function invalidFixtureReason(item: unknown): string | null {
  // Provider payloads are untrusted at runtime despite the declared type.
  const raw = item as ProviderFixtureShape | null | undefined;
  const fixture = raw?.fixture;
  if (
    !isExternalId(fixture?.id) ||
    typeof fixture.date !== 'string' ||
    typeof fixture.status?.short !== 'string'
  ) {
    return 'Skipping fixture — missing or invalid fixture metadata in provider response';
  }
  if (!isExternalId(raw?.teams?.home?.id) || !isExternalId(raw.teams.away?.id)) {
    return 'Skipping fixture — missing or invalid home or away team in provider response';
  }
  return null;
}

/**
 * Match Sync Service.
 *
 * Fetches fixtures (matches) for each watched league from API-Football and
 * upserts them into PostgreSQL. Resolves team references by `externalId`.
 * Only leagues whose `externalId` is in `SYNC_LEAGUE_IDS` are queried.
 * An empty list makes no requests. The season year is `SYNC_SEASON`
 * (default 2024) so the Free plan can serve fixture data. A 403 or 429
 * stops the loop.
 *
 * API-Football endpoint: GET /fixtures?league={id}&season={year}
 * Schedule: Every 6 hours (catches newly scheduled fixtures)
 */
export const syncMatchesService = {
  /**
   * Sync matches for watched leagues from API-Football.
   *
   * @returns Summary of sync results
   */
  async syncAll(): Promise<{ synced: number; errors: number }> {
    const leagueIds = config.SYNC_LEAGUE_IDS;

    if (leagueIds.length === 0) {
      logger.info('Skipping match sync — SYNC_LEAGUE_IDS is empty');
      return { synced: 0, errors: 0 };
    }

    const seasonYear = config.SYNC_SEASON;

    logger.info({ leagueIds, season: seasonYear }, 'Starting match sync from API-Football');

    const leagues = await prisma.league.findMany({
      where: { externalId: { in: leagueIds } },
      select: { id: true, externalId: true },
    });

    let synced = 0;
    let errors = 0;

    for (const league of leagues) {
      if (!league.externalId) continue;

      try {
        const response = await apiFootball.get<ApiFootballFixture>('/fixtures', {
          league: league.externalId,
          season: seasonYear,
        });

        // Validate each fixture here so one malformed item is skipped, not the whole league.
        const fixtures: ApiFootballFixture[] = [];
        for (const item of response.response) {
          const reason = invalidFixtureReason(item);
          if (reason) {
            logger.error({ fixtureId: fixtureIdOf(item) }, reason);
            errors++;
            continue;
          }
          fixtures.push(item);
        }

        const teamExternalIds = [
          ...new Set(fixtures.flatMap((item) => [item.teams.home.id, item.teams.away.id])),
        ];

        const teams =
          teamExternalIds.length === 0
            ? []
            : await prisma.team.findMany({
                where: { externalId: { in: teamExternalIds } },
                select: { id: true, externalId: true },
              });

        const teamIdByExternalId = new Map<number, string>();
        for (const team of teams) {
          if (team.externalId !== null) {
            teamIdByExternalId.set(team.externalId, team.id);
          }
        }

        for (const item of fixtures) {
          try {
            const homeTeamId = teamIdByExternalId.get(item.teams.home.id);
            const awayTeamId = teamIdByExternalId.get(item.teams.away.id);

            if (!homeTeamId || !awayTeamId) {
              logger.warn(
                {
                  fixtureId: item.fixture.id,
                  homeExternalId: item.teams.home.id,
                  awayExternalId: item.teams.away.id,
                },
                'Skipping fixture — team(s) not found in database. Sync teams first.',
              );
              continue;
            }

            const status = STATUS_MAP[item.fixture.status.short] ?? 'SCHEDULED';

            await prisma.match.upsert({
              where: { externalId: item.fixture.id },
              create: {
                externalId: item.fixture.id,
                leagueId: league.id,
                homeTeamId,
                awayTeamId,
                matchDate: new Date(item.fixture.date),
                status,
                homeScore: item.goals.home ?? 0,
                awayScore: item.goals.away ?? 0,
              },
              update: {
                matchDate: new Date(item.fixture.date),
                status,
                homeScore: item.goals.home ?? 0,
                awayScore: item.goals.away ?? 0,
              },
            });

            synced++;
          } catch (err) {
            logger.error({ err, fixtureId: fixtureIdOf(item) }, 'Failed to sync fixture');
            errors++;
          }
        }
      } catch (err) {
        logger.error(
          { err, leagueExternalId: league.externalId },
          'Failed to fetch fixtures for league',
        );
        errors++;

        if (isApiFootballAuthOrQuotaError(err)) {
          logger.error('Stopping match sync — API-Football returned 403 or 429');
          break;
        }
      }
    }

    // Invalidate match cache after successful sync
    await invalidateCache('matches:*');

    logger.info({ synced, errors }, 'Match sync completed');

    return { synced, errors };
  },
};
