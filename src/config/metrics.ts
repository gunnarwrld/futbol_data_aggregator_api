import { createHash, timingSafeEqual } from 'node:crypto';
import { type NextFunction, type Request, type Response } from 'express';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { config } from './index.js';

export const metricsRegistry = new Registry();

collectDefaultMetrics({ register: metricsRegistry });

export const footballDataRequestsAvailableMinute = new Gauge({
  name: 'football_data_requests_available_minute',
  help: 'football-data.org requests still available in the current minute',
  registers: [metricsRegistry],
});

export const footballDataRequestCounterReset = new Gauge({
  name: 'football_data_request_counter_reset',
  help: 'Seconds until the football-data.org minute counter resets',
  registers: [metricsRegistry],
});

export const footballDataRequestsTotal = new Counter({
  name: 'football_data_requests_total',
  help: 'football-data.org requests by endpoint class and status class',
  labelNames: ['endpoint', 'status_class'] as const,
  registers: [metricsRegistry],
});

export const footballDataRequestDurationSeconds = new Histogram({
  name: 'football_data_request_duration_seconds',
  help: 'football-data.org request duration in seconds',
  labelNames: ['endpoint'] as const,
  registers: [metricsRegistry],
});

export const syncJobRunsTotal = new Counter({
  name: 'sync_job_runs_total',
  help: 'Sync job runs by queue and result',
  labelNames: ['queue', 'result'] as const,
  registers: [metricsRegistry],
});

export const syncJobDurationSeconds = new Histogram({
  name: 'sync_job_duration_seconds',
  help: 'Sync job duration in seconds',
  labelNames: ['queue'] as const,
  registers: [metricsRegistry],
});

export const liveSyncSkippedTotal = new Counter({
  name: 'live_sync_skipped_total',
  help: 'Live sync skips by reason',
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});

export const httpRequestsTotal = new Counter({
  name: 'http_requests_total',
  help: 'HTTP requests by route template and status class',
  labelNames: ['route', 'status_class'] as const,
  registers: [metricsRegistry],
});

export const httpRequestDurationSeconds = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['route'] as const,
  registers: [metricsRegistry],
});

export function statusClass(status: number): string {
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  if (status >= 300) return '3xx';
  if (status >= 200) return '2xx';
  return 'other';
}

/** Coarse endpoint class so a competition or match id never becomes a label. */
export function footballDataEndpointClass(path: string): string {
  if (path.startsWith('/competitions/') && path.endsWith('/teams')) return 'teams';
  if (path.startsWith('/competitions/') && path.endsWith('/matches')) return 'matches';
  if (path.startsWith('/competitions/')) return 'competition';
  if (path.startsWith('/matches')) return 'matches';
  return 'other';
}

function readOptionalNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function observeFootballDataResponse(
  path: string,
  status: number,
  durationSeconds: number,
  headers: Headers,
): void {
  const endpoint = footballDataEndpointClass(path);
  footballDataRequestsTotal.inc({ endpoint, status_class: statusClass(status) });
  footballDataRequestDurationSeconds.observe({ endpoint }, durationSeconds);

  const available = readOptionalNumber(headers, 'X-Requests-Available-Minute');
  if (available !== undefined) footballDataRequestsAvailableMinute.set(available);

  const reset = readOptionalNumber(headers, 'X-RequestCounter-Reset');
  if (reset !== undefined) footballDataRequestCounterReset.set(reset);
}

export function observeFootballDataFailure(path: string, durationSeconds: number): void {
  const endpoint = footballDataEndpointClass(path);
  footballDataRequestsTotal.inc({ endpoint, status_class: 'error' });
  footballDataRequestDurationSeconds.observe({ endpoint }, durationSeconds);
}

export function observeSyncJob(queue: string, result: string, durationSeconds: number): void {
  syncJobRunsTotal.inc({ queue, result });
  syncJobDurationSeconds.observe({ queue }, durationSeconds);
}

export function observeLiveSyncSkip(reason: string): void {
  liveSyncSkippedTotal.inc({ reason });
}

function tokensMatch(provided: string, expected: string): boolean {
  const left = createHash('sha256').update(provided).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}

function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1];
}

export async function metricsHandler(req: Request, res: Response): Promise<void> {
  const expected = config.METRICS_TOKEN;
  if (expected === undefined || expected === '') {
    res.status(404).end();
    return;
  }

  const provided = bearerToken(req.header('authorization'));
  if (provided === undefined || !tokensMatch(provided, expected)) {
    res.status(401).end();
    return;
  }

  res.setHeader('Content-Type', metricsRegistry.contentType);
  res.status(200).send(await metricsRegistry.metrics());
}

/**
 * Express clears `baseUrl` when a handler fails, which would leave `/:id` for every
 * resource. The mount paths hold no parameters, so they are the start of the URL.
 */
function mountPath(req: Request, routePath: string): string {
  const segments = (path: string): string[] => path.split('/').filter((part) => part !== '');
  const all = segments(req.originalUrl.split('?')[0] ?? '');
  const mounted = all.slice(0, Math.max(0, all.length - segments(routePath).length));
  return mounted.map((part) => `/${part}`).join('');
}

function routeTemplate(req: Request): string {
  const route = req.route as { path?: unknown } | undefined;
  const routePath = route?.path;
  if (typeof routePath === 'string') {
    return `${req.baseUrl || mountPath(req, routePath)}${routePath}`;
  }
  if (req.path === '/health' || req.path === '/metrics') return req.path;
  return 'unmatched';
}

export function httpMetricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const route = routeTemplate(req);
    const durationSeconds = Number(process.hrtime.bigint() - started) / 1e9;
    httpRequestsTotal.inc({ route, status_class: statusClass(res.statusCode) });
    httpRequestDurationSeconds.observe({ route }, durationSeconds);
  });
  next();
}
