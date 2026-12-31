import { createHash, timingSafeEqual } from 'node:crypto';
import { type NextFunction, type Request, type Response } from 'express';
import { config } from '../config/index.js';
import { metricsRegistry } from '../config/metrics.js';
import { AppError } from '../utils/AppError.js';

/**
 * Compare in constant time. Both sides are hashed first so the comparison
 * does not leak the token's length either.
 */
function tokensMatch(presented: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

/** The token from `Authorization: Bearer <token>`, or undefined. */
function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match?.[1];
}

/**
 * `GET /metrics`: the Prometheus registry in the text exposition format.
 *
 * Disabled (404, like any unknown route) unless `METRICS_TOKEN` is set.
 * Otherwise it requires `Authorization: Bearer <METRICS_TOKEN>` and answers
 * 401 to a missing or wrong token.
 */
export async function getMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  const expected = config.METRICS_TOKEN;
  if (expected === undefined) {
    next(AppError.notFound(`Route ${req.method} ${req.originalUrl}`));
    return;
  }

  const presented = bearerToken(req.get('authorization'));
  if (presented === undefined || !tokensMatch(presented, expected)) {
    res.set('WWW-Authenticate', 'Bearer');
    next(AppError.unauthorized('A valid metrics bearer token is required'));
    return;
  }

  res.set('Content-Type', metricsRegistry.contentType);
  res.set('Cache-Control', 'no-store');
  res.send(await metricsRegistry.metrics());
}
