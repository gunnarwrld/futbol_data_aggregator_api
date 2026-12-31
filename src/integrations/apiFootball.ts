import { type z } from 'zod';
import { config } from '../config/index.js';
import { logger } from '../config/logger.js';
import {
  apiFootballEndpointLabel,
  apiFootballRequestDurationSeconds,
  apiFootballRequestsTotal,
  recordApiFootballQuota,
} from '../config/metrics.js';
import { type ApiFootballResponse } from '../types/index.js';
import { apiFootballEnvelopeSchema } from './apiFootball.schemas.js';

/**
 * HTTP failure from API-Football. `status` is the upstream status code.
 */
export class ApiFootballRequestError extends Error {
  readonly status: number;
  readonly statusText: string;

  constructor(status: number, statusText: string) {
    super(`API-Football request failed: ${status} ${statusText}`);
    this.name = 'ApiFootballRequestError';
    this.status = status;
    this.statusText = statusText;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * An attempt that did not finish within `API_FOOTBALL_TIMEOUT_MS`, either
 * while waiting for the response or while reading its body.
 */
export class ApiFootballTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, options?: ErrorOptions) {
    super(`API-Football request timed out after ${timeoutMs} ms`, options);
    this.name = 'ApiFootballTimeoutError';
    this.timeoutMs = timeoutMs;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * 403 (bad or disallowed key) and 429 (daily/minute quota) should stop a sync
 * loop. Continuing would spend another request per remaining league.
 */
export function isApiFootballAuthOrQuotaError(err: unknown): boolean {
  return err instanceof ApiFootballRequestError && (err.status === 403 || err.status === 429);
}

/**
 * API-Football reports failures either as a non-empty array or as an object
 * keyed by field. Empty arrays and empty objects are successful responses.
 */
function hasApiErrors(errors: unknown): boolean {
  if (Array.isArray(errors)) return errors.length > 0;
  if (typeof errors !== 'object' || errors === null) return false;
  return Object.keys(errors).length > 0;
}

/**
 * Throw if a parsed body lists API errors. Runs before envelope validation so
 * an error payload is reported as such, not as a malformed envelope.
 */
function throwOnApiErrors(endpoint: string, body: unknown): void {
  if (typeof body !== 'object' || body === null || !('errors' in body)) return;
  if (!hasApiErrors(body.errors)) return;

  logger.error({ endpoint, errors: body.errors }, 'API-Football returned errors');
  throw new Error(`API-Football errors: ${JSON.stringify(body.errors)}`);
}

/**
 * Upstream statuses worth another attempt. 4xx never is: the same request
 * would fail again (400/401/403/404) or spend more quota (429).
 */
const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);

/**
 * Default extra attempts after a retryable failure. The free plan allows
 * 100 requests a day and every attempt counts, so keep this small.
 */
const DEFAULT_RETRIES = 2;
/** Upper bound for `options.retries`; anything above would burn the quota. */
const MAX_RETRIES = 5;
const FIRST_RETRY_DELAY_MS = 1_000;
const LATER_RETRY_DELAY_MS = 3_000;
/** Spread each backoff by ±25% so parallel jobs do not retry in lockstep. */
const RETRY_JITTER = 0.25;
/** Longest `Retry-After` wait honoured, so one request cannot hold a job for minutes. */
const MAX_RETRY_AFTER_MS = 10_000;

export interface ApiFootballGetOptions<T> {
  /**
   * Schema for one item of `response`. Items that fail it are dropped and
   * logged once each; valid items are returned. Without a schema items are
   * returned unchecked.
   */
  schema?: z.ZodType<T>;
  /**
   * Extra attempts after an HTTP 500/502/503/504 or a timeout: an integer
   * from 0 to 5, default 2. Every attempt is a real upstream request against
   * the daily quota.
   */
  retries?: number;
}

type AttemptResult =
  | { ok: true; body: unknown }
  | {
      ok: false;
      error: ApiFootballRequestError | ApiFootballTimeoutError;
      retryable: boolean;
      retryAfterMs?: number;
      /** Log fields that describe the failure. */
      details: Record<string, unknown>;
    };

/**
 * API-Football HTTP client.
 *
 * Centralized client for making requests to the API-Football v3 API.
 * Handles authentication, rate limiting awareness, and error mapping.
 *
 * @see https://www.api-football.com/documentation-v3
 *
 * API-Football Rate Limits (Free Tier):
 * - 100 requests/day
 * - 10 requests/minute
 */
export const apiFootball = {
  /**
   * Base headers for all API-Football requests.
   */
  get headers(): Record<string, string> {
    return {
      'x-apisports-key': config.API_FOOTBALL_KEY,
      'Content-Type': 'application/json',
    };
  },

  /**
   * Make a GET request to API-Football.
   *
   * Each attempt times out after `API_FOOTBALL_TIMEOUT_MS`. HTTP 500/502/503/504
   * and timeouts are retried (see `options.retries`) with a 1 s then 3 s
   * backoff, or the upstream `Retry-After` capped at 10 s. Other failures
   * throw at once.
   *
   * @param endpoint - API endpoint path (e.g., '/leagues', '/fixtures')
   * @param params - Query parameters
   * @param options - Item schema and retry count
   * @returns Parsed API-Football response with only the valid items, and
   *   `dropped` set to the number of items that failed the schema
   *
   * @example
   * ```ts
   * const response = await apiFootball.get('/leagues', { country: 'England' }, {
   *   schema: apiFootballLeagueSchema,
   * });
   * ```
   */
  async get<T = unknown>(
    endpoint: string,
    params?: Record<string, string | number>,
    options: ApiFootballGetOptions<T> = {},
  ): Promise<ApiFootballResponse<T>> {
    const retries = options.retries ?? DEFAULT_RETRIES;
    // A caller bug, not an upstream failure: NaN or Infinity would lift the limit.
    if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) {
      throw new RangeError(
        `API-Football retries must be an integer from 0 to ${MAX_RETRIES}, got ${String(retries)}`,
      );
    }

    const body = await request(endpoint, params, retries);

    throwOnApiErrors(endpoint, body);

    const envelope = apiFootballEnvelopeSchema.safeParse(body);
    if (!envelope.success) {
      logger.error(
        { endpoint, issues: summarizeIssues(envelope.error) },
        'API-Football returned an invalid response envelope',
      );
      throw new Error('API-Football returned an invalid response envelope');
    }

    const items = options.schema
      ? validItems(endpoint, envelope.data.response, options.schema)
      : (envelope.data.response as T[]);

    const dropped = envelope.data.response.length - items.length;

    logger.debug(
      { endpoint, results: envelope.data.results, valid: items.length, dropped },
      'API-Football response received',
    );

    return { ...envelope.data, response: items, dropped };
  },

  /**
   * Check the current API usage / rate limit status.
   */
  async getStatus(): Promise<unknown> {
    // /status returns an object in `response`, not a list, so it skips the
    // envelope and item checks.
    const body = await request('/status', undefined, DEFAULT_RETRIES);
    throwOnApiErrors('/status', body);
    return body;
  },
};

const MAX_ERROR_BODY_LENGTH = 500;

/**
 * Read a failed response's body for the log. API-Sports explains a 403 in the
 * body (for example a missing application key); the status alone does not.
 */
async function readErrorBody(response: Response): Promise<string | undefined> {
  try {
    const body = await response.text();
    return body.slice(0, MAX_ERROR_BODY_LENGTH);
  } catch {
    return undefined;
  }
}

/**
 * Send the request, retrying 5xx and timeouts, and return the parsed JSON body.
 */
async function request(
  endpoint: string,
  params: Record<string, string | number> | undefined,
  retries: number,
): Promise<unknown> {
  const url = new URL(`${config.API_FOOTBALL_BASE_URL}${endpoint}`);

  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      url.searchParams.append(key, String(value));
    });
  }

  const maxAttempts = retries + 1;

  for (let attempt = 1; ; attempt++) {
    logger.debug({ endpoint, params, attempt }, 'API-Football request');

    const result = await attemptRequest(endpoint, url.toString());
    if (result.ok) return result.body;

    if (!result.retryable || attempt >= maxAttempts) {
      logger.error({ endpoint, attempt, ...result.details }, 'API-Football request failed');
      throw result.error;
    }

    const delayMs = result.retryAfterMs ?? backoffDelayMs(attempt);
    logger.warn(
      { endpoint, attempt, maxAttempts, delayMs, ...result.details },
      'Retrying API-Football request',
    );
    await sleep(delayMs);
  }
}

/**
 * One upstream request. The timeout covers both the response and the body read.
 *
 * Every attempt is a real request against the quota, so each one is timed
 * and counted under its outcome: the HTTP status, `timeout` or
 * `network_error`. Quota headers are read from every response, errors too.
 */
async function attemptRequest(endpoint: string, url: string): Promise<AttemptResult> {
  const timeoutMs = config.API_FOOTBALL_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const labels = { endpoint: apiFootballEndpointLabel(endpoint) };
  const endTimer = apiFootballRequestDurationSeconds.startTimer(labels);
  let outcome = 'network_error';

  try {
    let response: Response;
    try {
      response = await fetch(url, { method: 'GET', headers: apiFootball.headers, signal });
    } catch (err) {
      // Network errors other than the timeout are not retried.
      if (!signal.aborted) throw err;
      outcome = 'timeout';
      return timedOut(timeoutMs, err);
    }

    outcome = String(response.status);
    recordApiFootballQuota(response.headers);

    if (!response.ok) {
      const retryable = RETRYABLE_STATUSES.has(response.status);
      return {
        ok: false,
        error: new ApiFootballRequestError(response.status, response.statusText),
        retryable,
        retryAfterMs: retryable
          ? parseRetryAfterMs(response.headers.get('retry-after'))
          : undefined,
        details: {
          status: response.status,
          statusText: response.statusText,
          upstreamBody: await readErrorBody(response),
        },
      };
    }

    try {
      return { ok: true, body: await response.json() };
    } catch (err) {
      if (signal.aborted) {
        outcome = 'timeout';
        return timedOut(timeoutMs, err);
      }

      logger.error({ endpoint, err }, 'API-Football returned a non-JSON body');
      throw new Error('API-Football returned a non-JSON body', { cause: err });
    }
  } finally {
    endTimer();
    apiFootballRequestsTotal.inc({ ...labels, outcome });
  }
}

function timedOut(timeoutMs: number, cause: unknown): AttemptResult {
  return {
    ok: false,
    error: new ApiFootballTimeoutError(timeoutMs, { cause }),
    retryable: true,
    details: { timeoutMs },
  };
}

/**
 * About 1 s before the first retry and 3 s before later ones, with jitter.
 */
function backoffDelayMs(attempt: number): number {
  const base = attempt === 1 ? FIRST_RETRY_DELAY_MS : LATER_RETRY_DELAY_MS;
  return Math.round(base * (1 - RETRY_JITTER + Math.random() * 2 * RETRY_JITTER));
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * IMF-fixdate, the HTTP date format servers must send, e.g.
 * `Thu, 17 Dec 2026 10:00:08 GMT`.
 *
 * RFC 9110 section 5.6.7 also asks recipients to accept the obsolete RFC 850
 * and asctime forms. They are deliberately not parsed here: API-Football sits
 * behind servers that send IMF-fixdate, and any other form falls back to the
 * normal backoff, which is always safe.
 */
const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

/**
 * Epoch ms of a strictly valid IMF-fixdate, or undefined. The day and time
 * must exist (no Feb 30, no 25:00) and the weekday must match the date.
 */
function parseImfFixdate(value: string): number | undefined {
  const match = IMF_FIXDATE.exec(value);
  if (!match) return undefined;

  const [, weekday, day, month, year, hour, minute, second] = match;
  const parts = [year, day, hour, minute, second].map(Number);
  const [y = NaN, d = NaN, h = NaN, min = NaN, sec = NaN] = parts;
  const ms = Date.UTC(y, MONTHS.indexOf(month ?? ''), d, h, min, sec);

  // Date.UTC rolls out-of-range fields over (Feb 30 becomes Mar 2), so a
  // valid date must read back with the same day, time and weekday.
  const date = new Date(ms);
  const valid =
    date.getUTCDate() === d &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === min &&
    date.getUTCSeconds() === sec &&
    WEEKDAYS[date.getUTCDay()] === weekday;

  return valid ? ms : undefined;
}

/**
 * `Retry-After` as unsigned delay-seconds or a strict IMF-fixdate, capped at
 * `MAX_RETRY_AFTER_MS`. Returns undefined when absent or in any other form
 * (`-1`, `1.5`, RFC 850, asctime), which then uses the normal backoff.
 */
function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;

  const value = header.trim();
  let delayMs: number;
  if (/^\d+$/.test(value)) {
    delayMs = Number(value) * 1_000;
  } else {
    const dateMs = parseImfFixdate(value);
    if (dateMs === undefined) return undefined;
    delayMs = dateMs - Date.now();
  }

  return Math.min(Math.max(delayMs, 0), MAX_RETRY_AFTER_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Keep the items that match `schema`. Each dropped item is logged once with
 * its index and the failed paths, never the item itself.
 */
function validItems<T>(endpoint: string, items: unknown[], schema: z.ZodType<T>): T[] {
  const valid: T[] = [];

  items.forEach((item, index) => {
    const result = schema.safeParse(item);
    if (result.success) {
      valid.push(result.data);
      return;
    }

    logger.warn(
      { endpoint, index, issues: summarizeIssues(result.error) },
      'Dropping invalid API-Football item',
    );
  });

  return valid;
}

/**
 * Zod issues reduced to path, code and message. Zod 4 does not copy the input
 * into issues, so nothing from the payload is logged.
 */
function summarizeIssues(error: z.ZodError): { path: string; code: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    code: issue.code,
    message: issue.message,
  }));
}
