import { type NextFunction, type Request, type Response } from 'express';
import { httpRequestDurationSeconds, httpRequestsTotal } from '../config/metrics.js';

/** Scrapes are not counted, so a scrape cannot change what it reads. */
const UNCOUNTED_PATHS = new Set(['/metrics']);

/**
 * Count and time every request by method, route template and status code.
 *
 * The route label is `req.baseUrl + req.route.path` (for example
 * `/api/v1/matches/:id`), or `unmatched` when no string route matched
 * (404s, the regex catch-all, CORS preflights). Raw URLs never become
 * labels, so ids and query strings cannot explode the series count.
 *
 * The template is captured when Express assigns `req.route`. By `finish`
 * the router may already have restored `req.baseUrl`: a handler that calls
 * `next(err)` leaves its routers before the error handler responds, and the
 * label would then lose its mount prefix.
 */
export function httpMetrics(req: Request, res: Response, next: NextFunction): void {
  if (UNCOUNTED_PATHS.has(req.path)) {
    next();
    return;
  }

  const endTimer = httpRequestDurationSeconds.startTimer();
  let route = 'unmatched';
  let matched: unknown;

  Object.defineProperty(req, 'route', {
    configurable: true,
    enumerable: true,
    get: () => matched,
    set: (value: unknown) => {
      matched = value;
      const path = (value as { path?: unknown } | undefined)?.path;
      route = typeof path === 'string' ? req.baseUrl + path : 'unmatched';
    },
  });

  res.on('finish', () => {
    const labels = { method: req.method, route };
    endTimer(labels);
    httpRequestsTotal.inc({ ...labels, status_code: String(res.statusCode) });
  });

  next();
}
