import {
  footballData,
  isFootballDataRefusal,
  type FootballDataCompetition,
} from '../integrations/footballData.js';
import { leagueRepository } from '../repositories/league.repository.js';
import { invalidateCache } from '../middleware/cache.js';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { finishSync, SKIPPED_SYNC, type SyncResult } from './syncFailure.js';

/** "2026/2027", or "2026" for a season played inside one calendar year. */
function seasonLabel(season: FootballDataCompetition['currentSeason']): string {
  if (!season) return 'Unknown';

  const start = season.startDate.slice(0, 4);
  const end = season.endDate.slice(0, 4);
  return start === end ? start : `${start}/${end}`;
}

/**
 * League Sync Service.
 *
 * Makes one `GET /competitions/{id}` request per id in `SYNC_LEAGUE_IDS` and upserts
 * the league by `externalId`. An empty list makes no requests. A refusal (bad key,
 * plan or rate limit) stops the loop.
 *
 * Schedule: every 24 hours.
 */
export const syncLeaguesService = {
  /** @throws SyncFailedError when a league could not be fetched or none was stored. */
  async syncAll(): Promise<SyncResult> {
    const leagueIds = config.SYNC_LEAGUE_IDS;

    if (leagueIds.length === 0) {
      logger.info('Skipping league sync: SYNC_LEAGUE_IDS is empty');
      return SKIPPED_SYNC;
    }

    logger.info({ leagueIds }, 'Starting league sync');

    let synced = 0;
    let errors = 0;
    let requestError: unknown;

    for (const id of leagueIds) {
      let competition: FootballDataCompetition;

      try {
        competition = await footballData.getCompetition(id);
      } catch (err) {
        errors++;
        requestError = err;
        logger.error({ err, leagueExternalId: id }, 'Failed to fetch league');
        if (isFootballDataRefusal(err)) break;
        continue;
      }

      try {
        await leagueRepository.upsertByExternalId(competition.id, {
          externalId: competition.id,
          name: competition.name,
          country: competition.area.name,
          season: seasonLabel(competition.currentSeason),
        });
        synced++;
      } catch (err) {
        errors++;
        logger.error({ err, leagueExternalId: id }, 'Failed to store league');
      }
    }

    await invalidateCache('leagues:*');

    logger.info({ total: leagueIds.length, synced, errors }, 'League sync finished');

    return finishSync('leagues', { synced, errors }, requestError);
  },
};
