import { z } from 'zod';

/**
 * football-data.org competition ids, all in its free plan:
 * Premier League `2021`, La Liga `2014`, UEFA Champions League `2001`.
 *
 * @see https://api.football-data.org/v4/competitions
 */
export const DEFAULT_SYNC_LEAGUE_IDS = '2021,2014,2001';

/**
 * Parse `SYNC_LEAGUE_IDS`.
 *
 * An empty string syncs nothing. Otherwise the value must be a comma-separated
 * list of positive integers. Duplicates are removed and order is preserved.
 */
export function parseSyncLeagueIds(raw: string): number[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];

  const seen = new Set<number>();
  const ids: number[] = [];

  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (token.length === 0) continue;

    if (!/^[1-9]\d*$/.test(token)) {
      throw new Error(
        `SYNC_LEAGUE_IDS must be a comma-separated list of positive integers (received "${token}")`,
      );
    }

    const id = Number(token);
    if (!Number.isSafeInteger(id)) {
      throw new Error(`SYNC_LEAGUE_IDS entry is out of range: ${token}`);
    }

    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }

  return ids;
}

/**
 * Env schema for `SYNC_LEAGUE_IDS`.
 * Missing values fall back to {@link DEFAULT_SYNC_LEAGUE_IDS}.
 */
export const syncLeagueIdsSchema = z
  .string()
  .default(DEFAULT_SYNC_LEAGUE_IDS)
  .transform((value, ctx) => {
    try {
      return parseSyncLeagueIds(value);
    } catch (err) {
      ctx.addIssue(err instanceof Error ? err.message : 'Invalid SYNC_LEAGUE_IDS');
      return z.NEVER;
    }
  });
