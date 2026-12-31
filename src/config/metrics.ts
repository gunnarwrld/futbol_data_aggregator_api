import { type Job } from 'bullmq';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/**
 * Prometheus metrics, served by `GET /metrics`.
 *
 * A dedicated registry rather than prom-client's global one, so only the
 * metrics below (and the Node.js process defaults) are exposed. BullMQ
 * workers run inside the API process, so this one registry covers HTTP,
 * the sync jobs and the API-Football client.
 *
 * Labels never carry raw URLs, query strings, API keys or ids: HTTP routes
 * are templates (`/api/v1/matches/:id`) and API-Football endpoints are paths.
 */
export const metricsRegistry = new Registry();

collectDefaultMetrics({ register: metricsRegistry });

/* ── API-Football quota (from response headers) ────────── */

export const apiFootballDailyRemaining = new Gauge({
  name: 'api_football_daily_remaining',
  help: 'Requests left today on the API-Football plan (x-ratelimit-requests-remaining)',
  registers: [metricsRegistry],
});

export const apiFootballDailyLimit = new Gauge({
  name: 'api_football_daily_limit',
  help: 'Daily request limit of the API-Football plan (x-ratelimit-requests-limit)',
  registers: [metricsRegistry],
});

export const apiFootballMinuteRemaining = new Gauge({
  name: 'api_football_minute_remaining',
  help: 'Requests left in the current minute on API-Football (X-RateLimit-Remaining)',
  registers: [metricsRegistry],
});

export const apiFootballMinuteLimit = new Gauge({
  name: 'api_football_minute_limit',
  help: 'Per-minute request limit of the API-Football plan (X-RateLimit-Limit)',
  registers: [metricsRegistry],
});

/* ── API-Football requests ─────────────────────────────── */

export const apiFootballRequestsTotal = new Counter({
  name: 'api_football_requests_total',
  help: 'API-Football attempts, retries included. outcome is the HTTP status, timeout or network_error',
  labelNames: ['endpoint', 'outcome'] as const,
  registers: [metricsRegistry],
});

export const apiFootballRequestDurationSeconds = new Histogram({
  name: 'api_football_request_duration_seconds',
  help: 'Duration of one API-Football attempt, body read included',
  labelNames: ['endpoint'] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  registers: [metricsRegistry],
});

/* ── Sync jobs ─────────────────────────────────────────── */

export const syncJobRunsTotal = new Counter({
  name: 'sync_job_runs_total',
  help: 'BullMQ sync job attempts by queue and result (completed or failed)',
  labelNames: ['queue', 'result'] as const,
  registers: [metricsRegistry],
});

export const syncJobDurationSeconds = new Histogram({
  name: 'sync_job_duration_seconds',
  help: 'Duration of one BullMQ sync job attempt',
  labelNames: ['queue'] as const,
  buckets: [0.1, 0.5, 1, 5, 10, 30, 60, 120, 300, 600],
  registers: [metricsRegistry],
});

/**
 * Why a live sync tick made no API-Football request:
 * - `empty_ids`: `SYNC_LEAGUE_IDS` is empty
 * - `backoff`: a backoff window is open (idle, empty catalog, or 403/429)
 * - `no_leagues`: none of the watched leagues are stored yet
 * - `no_candidate`: no watched match is live, paused or about to start
 */
export const LIVE_SYNC_SKIP_REASONS = ['empty_ids', 'backoff', 'no_leagues', 'no_candidate'] as const;

export type LiveSyncSkipReason = (typeof LIVE_SYNC_SKIP_REASONS)[number];

export const liveSyncSkippedTotal = new Counter({
  name: 'live_sync_skipped_total',
  help: 'Live sync ticks that made no API-Football request, by reason',
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});

// Start every reason at 0 so rate() and absent() work before the first skip.
for (const reason of LIVE_SYNC_SKIP_REASONS) {
  liveSyncSkippedTotal.inc({ reason }, 0);
}

/* ── HTTP ──────────────────────────────────────────────── */

export const httpRequestsTotal = new Counter({
  name: 'http_requests_total',
  help: 'HTTP requests by method, route template (or unmatched) and status code',
  labelNames: ['method', 'route', 'status_code'] as const,
  registers: [metricsRegistry],
});

export const httpRequestDurationSeconds = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration by method and route template (or unmatched)',
  labelNames: ['method', 'route'] as const,
  registers: [metricsRegistry],
});

/* ── Helpers ───────────────────────────────────────────── */

/**
 * The endpoint as a label: the path only, without a query string, and with
 * any all-digit segment replaced by `:id`. Callers pass a fixed path such as
 * `/fixtures`; this keeps a stray id out of the label anyway.
 */
export function apiFootballEndpointLabel(endpoint: string): string {
  const [path = ''] = endpoint.split('?');
  return path.replace(/\/\d+(?=\/|$)/g, '/:id');
}

/** A header as a non-negative integer, or undefined when missing or malformed. */
function headerCount(headers: Headers, name: string): number | undefined {
  const value = headers.get(name)?.trim();
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

const QUOTA_GAUGES: [string, Gauge][] = [
  ['x-ratelimit-requests-remaining', apiFootballDailyRemaining],
  ['x-ratelimit-requests-limit', apiFootballDailyLimit],
  ['x-ratelimit-remaining', apiFootballMinuteRemaining],
  ['x-ratelimit-limit', apiFootballMinuteLimit],
];

/**
 * Copy API-Football's quota headers into the gauges. `Headers.get` is
 * case-insensitive. A missing or non-numeric header leaves its gauge as it
 * was, so one odd response cannot blank the last known quota.
 */
export function recordApiFootballQuota(headers: Headers): void {
  for (const [name, gauge] of QUOTA_GAUGES) {
    const value = headerCount(headers, name);
    if (value !== undefined) gauge.set(value);
  }
}

/**
 * Wrap a BullMQ processor so each attempt is timed and counted as
 * `completed` or `failed`. A failure is rethrown unchanged, so BullMQ still
 * sees it and applies the job's retry policy.
 */
export function instrumentSyncJob(
  queue: string,
  processor: (job: Job) => Promise<void>,
): (job: Job) => Promise<void> {
  return async (job) => {
    const endTimer = syncJobDurationSeconds.startTimer({ queue });
    try {
      await processor(job);
      syncJobRunsTotal.inc({ queue, result: 'completed' });
    } catch (err) {
      syncJobRunsTotal.inc({ queue, result: 'failed' });
      throw err;
    } finally {
      endTimer();
    }
  };
}
