import { footballData, isFootballDataRefusal } from '../integrations/footballData.js';
import { parseProviderMatch, type ProviderMatch } from '../integrations/footballDataMatch.js';
import { invalidateCache } from '../middleware/cache.js';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { prisma } from '../config/database.js';
import { finishSync, SKIPPED_SYNC, type SyncCounts, type SyncResult } from './syncFailure.js';

/** Internal team ids by provider id, loaded with one query for a whole list of matches. */
async function loadTeamIds(matches: ProviderMatch[]): Promise<Map<number, string>> {
  const externalIds = new Set<number>();
  for (const { homeTeamId, awayTeamId } of matches) {
    if (homeTeamId !== null) externalIds.add(homeTeamId);
    if (awayTeamId !== null) externalIds.add(awayTeamId);
  }

  const teamIds = new Map<number, string>();
  if (externalIds.size === 0) return teamIds;

  const teams = await prisma.team.findMany({
    where: { externalId: { in: [...externalIds] } },
    select: { id: true, externalId: true },
  });
  for (const { id, externalId } of teams) {
    if (externalId !== null) teamIds.set(externalId, id);
  }

  return teamIds;
}

async function storeMatches(leagueId: string, items: unknown[]): Promise<SyncCounts> {
  let synced = 0;
  let errors = 0;

  // One malformed match is skipped, not the whole league.
  const matches: ProviderMatch[] = [];
  for (const item of items) {
    const match = parseProviderMatch(item);
    if (match) {
      matches.push(match);
    } else {
      errors++;
      logger.error(
        { matchId: (item as { id?: unknown } | null)?.id },
        'Skipping malformed match in provider response',
      );
    }
  }

  const teamIds = await loadTeamIds(matches);

  for (const match of matches) {
    // A knockout match has no teams until the draw. A later sync stores it.
    if (match.homeTeamId === null || match.awayTeamId === null) continue;

    const homeTeamId = teamIds.get(match.homeTeamId);
    const awayTeamId = teamIds.get(match.awayTeamId);

    if (!homeTeamId || !awayTeamId) {
      logger.warn(
        {
          matchId: match.externalId,
          homeExternalId: match.homeTeamId,
          awayExternalId: match.awayTeamId,
        },
        'Skipping match: a team is not in the database yet',
      );
      continue;
    }

    const data = {
      homeTeamId,
      awayTeamId,
      matchDate: match.matchDate,
      status: match.status,
      homeScore: match.homeScore,
      awayScore: match.awayScore,
    };

    try {
      await prisma.match.upsert({
        where: { externalId: match.externalId },
        create: { externalId: match.externalId, leagueId, ...data },
        update: data,
      });
      synced++;
    } catch (err) {
      errors++;
      logger.error({ err, matchId: match.externalId }, 'Failed to store match');
    }
  }

  return { synced, errors };
}

/**
 * Match Sync Service.
 *
 * Makes one `GET /competitions/{id}/matches` request per watched league that is already
 * stored, and upserts the matches of its current season by `externalId`. Without synced
 * teams no match could be stored, so no request is made. A refusal stops the loop.
 *
 * Schedule: every 6 hours.
 */
export const syncMatchesService = {
  /** @throws SyncFailedError when a league could not be fetched or no match was stored. */
  async syncAll(): Promise<SyncResult> {
    const leagueIds = config.SYNC_LEAGUE_IDS;

    if (leagueIds.length === 0) {
      logger.info('Skipping match sync: SYNC_LEAGUE_IDS is empty');
      return SKIPPED_SYNC;
    }

    const leagues = await prisma.league.findMany({
      where: { externalId: { in: leagueIds } },
      select: { id: true, externalId: true },
    });

    if (leagues.length === 0) {
      logger.warn({ leagueIds }, 'Skipping match sync: no watched league is stored yet');
      return SKIPPED_SYNC;
    }

    const syncedTeam = await prisma.team.findFirst({
      where: { externalId: { not: null } },
      select: { id: true },
    });

    if (!syncedTeam) {
      logger.warn('Skipping match sync: no synced team is stored yet');
      return SKIPPED_SYNC;
    }

    logger.info({ leagueIds }, 'Starting match sync');

    let synced = 0;
    let errors = 0;
    let requestError: unknown;

    for (const { id, externalId } of leagues) {
      if (externalId === null) continue;

      let items: unknown[];

      try {
        items = await footballData.getMatches(externalId);
      } catch (err) {
        errors++;
        requestError = err;
        logger.error({ err, leagueExternalId: externalId }, 'Failed to fetch matches for league');
        if (isFootballDataRefusal(err)) break;
        continue;
      }

      const counts = await storeMatches(id, items);
      synced += counts.synced;
      errors += counts.errors;
    }

    await invalidateCache('matches:*');

    logger.info({ synced, errors }, 'Match sync finished');

    return finishSync('matches', { synced, errors }, requestError);
  },
};
