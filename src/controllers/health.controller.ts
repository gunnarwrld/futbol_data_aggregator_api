import { type Request, type Response } from 'express';
import { prisma } from '../config/database.js';
import { logger } from '../config/logger.js';
import { redis } from '../config/redis.js';

/** Longest wait for one dependency before readiness reports it as failed. */
export const READINESS_TIMEOUT_MS = 2_000;

/**
 * Run one dependency check. Resolves true when it answers within
 * `READINESS_TIMEOUT_MS`, false when it throws or times out. Never rejects.
 */
export async function probe(check: () => Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Readiness check timed out after ${READINESS_TIMEOUT_MS} ms`));
    }, READINESS_TIMEOUT_MS);
  });

  try {
    await Promise.race([check(), timeout]);
    return true;
  } catch (err) {
    logger.warn({ err }, 'Readiness check failed');
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /health/ready`: 200 when Postgres (`SELECT 1`) and Redis (`PING`)
 * both answer, 503 otherwise. The body names each dependency as `ok` or
 * `fail`; errors and connection details stay in the server log.
 *
 * `/health` stays the liveness check and touches neither dependency.
 */
export async function getReadiness(_req: Request, res: Response): Promise<void> {
  const [database, cache] = await Promise.all([
    probe(() => prisma.$queryRaw`SELECT 1`),
    probe(() => redis.ping()),
  ]);
  const ready = database && cache;

  res.status(ready ? 200 : 503).json({
    success: ready,
    data: {
      status: ready ? 'ready' : 'not_ready',
      checks: { database: database ? 'ok' : 'fail', redis: cache ? 'ok' : 'fail' },
    },
  });
}
