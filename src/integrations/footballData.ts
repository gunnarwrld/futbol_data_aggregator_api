import { z } from 'zod';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';

/**
 * football-data.org v4 client.
 *
 * Free plan: 10 requests a minute, delayed scores, no goals, cards or line-ups.
 * Lists default to the current season of the competition, so no season is sent.
 *
 * @see https://docs.football-data.org/general/v4/index.html
 */

/** One hung request would hold its queue, because workers run one job at a time. */
const REQUEST_TIMEOUT_MS = 15_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The provider answered with an HTTP error. */
export class FootballDataRequestError extends Error {
  readonly status: number;

  constructor(status: number, reason?: string) {
    super(`football-data.org answered HTTP ${status}${reason ? `: ${reason}` : ''}`);
    this.name = 'FootballDataRequestError';
    this.status = status;
  }
}

/** The provider answered with HTTP 200, but the body does not hold the data asked for. */
export class FootballDataResponseError extends Error {
  constructor(path: string) {
    super(`football-data.org sent an unexpected body for ${path}`);
    this.name = 'FootballDataResponseError';
  }
}

/** 400 is how the API answers an invalid token; 403 is a plan limit; 429 is the rate limit. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 429]);

/** True when asking again would get the same answer, so a sync should stop. */
export function isFootballDataRefusal(err: unknown): boolean {
  return err instanceof FootballDataRequestError && REFUSAL_STATUSES.has(err.status);
}

const errorBodySchema = z.object({ message: z.string() });

const competitionSchema = z.object({
  id: z.int().positive(),
  name: z.string().min(1),
  area: z.object({ name: z.string() }),
  currentSeason: z.object({ startDate: z.iso.date(), endDate: z.iso.date() }).nullable(),
});

export type FootballDataCompetition = z.infer<typeof competitionSchema>;

// Items stay unknown here. Each sync validates them one by one, so a malformed
// team or match is skipped instead of losing the whole list.
const teamListSchema = z.object({ teams: z.array(z.unknown()) });
const matchListSchema = z.object({ matches: z.array(z.unknown()) });

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

async function get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  logger.debug({ path }, 'football-data.org request');

  const response = await fetch(`${config.FOOTBALL_DATA_BASE_URL}${path}`, {
    headers: { 'X-Auth-Token': config.FOOTBALL_DATA_API_KEY },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await readJson(response);

  if (!response.ok) {
    const reason = errorBodySchema.safeParse(body).data?.message;
    logger.error({ path, status: response.status, reason }, 'football-data.org request failed');
    throw new FootballDataRequestError(response.status, reason);
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    logger.error(
      { path, issues: parsed.error.issues },
      'football-data.org sent an unexpected body',
    );
    throw new FootballDataResponseError(path);
  }

  return parsed.data;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export const footballData = {
  async getCompetition(id: number): Promise<FootballDataCompetition> {
    return get(`/competitions/${id}`, competitionSchema);
  },

  async getTeams(competitionId: number): Promise<unknown[]> {
    return (await get(`/competitions/${competitionId}/teams`, teamListSchema)).teams;
  },

  async getMatches(competitionId: number): Promise<unknown[]> {
    return (await get(`/competitions/${competitionId}/matches`, matchListSchema)).matches;
  },

  /**
   * Matches of every competition in the plan, on the UTC days from `from` to `to`.
   * The provider leaves out the `dateTo` day itself, so one day is added.
   */
  async getMatchesBetween(from: Date, to: Date): Promise<unknown[]> {
    const dateTo = utcDay(new Date(to.getTime() + DAY_MS));
    return (await get(`/matches?dateFrom=${utcDay(from)}&dateTo=${dateTo}`, matchListSchema))
      .matches;
  },
};
