import { z } from 'zod';
import { footballData, isFootballDataRefusal } from '../integrations/footballData.js';
import { externalIdSchema } from '../integrations/footballDataMatch.js';
import { teamRepository } from '../repositories/team.repository.js';
import { invalidateCache } from '../middleware/cache.js';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { prisma } from '../config/database.js';
import { finishSync, SKIPPED_SYNC, type SyncResult } from './syncFailure.js';

const teamSchema = z.object({
  id: externalIdSchema,
  name: z.string().min(1),
  tla: z.string().nullish(),
  venue: z.string().nullish(),
});

/**
 * Team Sync Service.
 *
 * Makes one `GET /competitions/{id}/teams` request per watched league that is already
 * stored, and upserts the teams of its current season by `externalId`. A refusal stops
 * the loop.
 *
 * Schedule: every 24 hours, after the leagues.
 */
export const syncTeamsService = {
  /** @throws SyncFailedError when a league could not be fetched or no team was stored. */
  async syncAll(): Promise<SyncResult> {
    const leagueIds = config.SYNC_LEAGUE_IDS;

    if (leagueIds.length === 0) {
      logger.info('Skipping team sync: SYNC_LEAGUE_IDS is empty');
      return SKIPPED_SYNC;
    }

    const leagues = await prisma.league.findMany({
      where: { externalId: { in: leagueIds } },
      select: { externalId: true },
    });

    if (leagues.length === 0) {
      logger.warn({ leagueIds }, 'Skipping team sync: no watched league is stored yet');
      return SKIPPED_SYNC;
    }

    logger.info({ leagueIds }, 'Starting team sync');

    let synced = 0;
    let errors = 0;
    let requestError: unknown;

    for (const { externalId } of leagues) {
      if (externalId === null) continue;

      let items: unknown[];

      try {
        items = await footballData.getTeams(externalId);
      } catch (err) {
        errors++;
        requestError = err;
        logger.error({ err, leagueExternalId: externalId }, 'Failed to fetch teams for league');
        if (isFootballDataRefusal(err)) break;
        continue;
      }

      for (const item of items) {
        const team = teamSchema.safeParse(item);

        if (!team.success) {
          errors++;
          logger.error({ issues: team.error.issues }, 'Skipping malformed team');
          continue;
        }

        const { id, name, tla, venue } = team.data;

        try {
          await teamRepository.upsertByExternalId(id, {
            externalId: id,
            name,
            shortName: tla ?? name.slice(0, 3).toUpperCase(),
            stadium: venue ?? 'Unknown',
          });
          synced++;
        } catch (err) {
          errors++;
          logger.error({ err, teamExternalId: id }, 'Failed to store team');
        }
      }
    }

    await invalidateCache('teams:*');

    logger.info({ synced, errors }, 'Team sync finished');

    return finishSync('teams', { synced, errors }, requestError);
  },
};
