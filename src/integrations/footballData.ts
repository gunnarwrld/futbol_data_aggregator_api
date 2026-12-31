import { z } from 'zod';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import { observeFootballDataFailure, observeFootballDataResponse } from '../config/metrics.js';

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

/** Two retries keep a blip from failing the job without burning the 10 req/min plan. */
const MAX_UPSTREAM_RETRIES = 2;
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504]);
const RETRY_BACKOFF_MS = [1_000, 3_000] as const;
const MAX_RETRY_AFTER_MS = 10_000;
const RETRY_JITTER_MS = 250;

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
  } catch (err) {
    // The time limit also covers the body. A timeout here is retried like any other.
    if (isTimeoutError(err)) throw err;
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

function backoffMs(attempt: number): number {
  const base = RETRY_BACKOFF_MS[attempt] ?? 3_000;
  return base + Math.floor(Math.random() * RETRY_JITTER_MS);
}

/** Honour Retry-After when it is a delay in seconds, but never wait past the cap. */
function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get('Retry-After');
  if (header !== null && header.trim() !== '') {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }
  }
  return backoffMs(attempt);
}

async function get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  logger.debug({ path }, 'football-data.org request');

  for (let attempt = 0; attempt <= MAX_UPSTREAM_RETRIES; attempt += 1) {
    const started = process.hrtime.bigint();
    try {
      const response = await fetch(`${config.FOOTBALL_DATA_BASE_URL}${path}`, {
        headers: { 'X-Auth-Token': config.FOOTBALL_DATA_API_KEY },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = await readJson(response);
      const durationSeconds = Number(process.hrtime.bigint() - started) / 1e9;
      observeFootballDataResponse(path, response.status, durationSeconds, response.headers);

      if (!response.ok) {
        const reason = errorBodySchema.safeParse(body).data?.message;
        if (RETRYABLE_STATUSES.has(response.status) && attempt < MAX_UPSTREAM_RETRIES) {
          logger.warn(
            { path, status: response.status, attempt: attempt + 1 },
            'Retrying football-data.org request',
          );
          await sleep(retryDelayMs(response, attempt));
          continue;
        }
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
    } catch (err) {
      if (err instanceof FootballDataRequestError || err instanceof FootballDataResponseError) {
        throw err;
      }
      const durationSeconds = Number(process.hrtime.bigint() - started) / 1e9;
      observeFootballDataFailure(path, durationSeconds);
      if (isTimeoutError(err) && attempt < MAX_UPSTREAM_RETRIES) {
        logger.warn(
          { path, attempt: attempt + 1 },
          'Retrying football-data.org request after timeout',
        );
        await sleep(backoffMs(attempt));
        continue;
      }
      throw err;
    }
  }

  throw new FootballDataRequestError(503);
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
