import { apiFootball, isApiFootballAuthOrQuotaError } from '../integrations/apiFootball.js';
import { apiFootballFixtureSchema } from '../integrations/apiFootball.schemas.js';
import { invalidateCache } from '../middleware/cache.js';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { prisma } from '../config/database.js';
import { MatchStatus } from '@prisma/client';
import { createMatchStatusMapper } from './matchStatus.js';
import { type ApiFootballFixture } from '../types/index.js';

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
 * Statuses come from `createMatchStatusMapper`; the raw code is stored in
 * `statusShort`. Goals are stored as received, so a match that has not
 * started has `null` scores, not 0-0.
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
    const toMatchStatus = createMatchStatusMapper();

    for (const league of leagues) {
      if (!league.externalId) continue;

      try {
        const response = await apiFootball.get<ApiFootballFixture>(
          '/fixtures',
          { league: league.externalId, season: seasonYear },
          { schema: apiFootballFixtureSchema },
        );

        for (const item of response.response) {
          try {
            // Resolve home and away teams by their externalId
            const homeTeam = await prisma.team.findUnique({
              where: { externalId: item.teams.home.id },
              select: { id: true },
            });

            const awayTeam = await prisma.team.findUnique({
              where: { externalId: item.teams.away.id },
              select: { id: true },
            });

            if (!homeTeam || !awayTeam) {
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

            // null for an unknown code: SCHEDULED on create, stored status kept on update.
            const status = toMatchStatus(item.fixture.status.short);
            const fields = {
              matchDate: new Date(item.fixture.date),
              statusShort: item.fixture.status.short,
              homeScore: item.goals.home,
              awayScore: item.goals.away,
              penaltyHome: item.score?.penalty?.home ?? null,
              penaltyAway: item.score?.penalty?.away ?? null,
            };

            await prisma.match.upsert({
              where: { externalId: item.fixture.id },
              create: {
                externalId: item.fixture.id,
                leagueId: league.id,
                homeTeamId: homeTeam.id,
                awayTeamId: awayTeam.id,
                status: status ?? MatchStatus.SCHEDULED,
                ...fields,
              },
              update: {
                ...(status ? { status } : {}),
                ...fields,
              },
            });

            synced++;
          } catch (err) {
            logger.error({ err, fixtureId: item.fixture.id }, 'Failed to sync fixture');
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
