import { vi } from 'vitest';
import type { Express } from 'express';

export interface FreshApp {
  app: Express;
  close: () => Promise<void>;
}

/**
 * Build a new `app` with extra env vars.
 *
 * `src/config/index.ts` parses the env once, and the integration setup file
 * has already imported it. Resetting the module registry makes the next
 * import of `app` read the stubbed env. The fresh graph opens its own Redis
 * client and pg pool; `close` releases them and restores the env.
 *
 * Env stubs are restored even when setup or teardown fails, so a broken
 * file does not leak its env into the next one.
 */
export async function importAppWithEnv(env: Record<string, string>): Promise<FreshApp> {
  try {
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    vi.resetModules();

    const { app } = await import('../../src/app.js');
    const { disconnectRedis } = await import('../../src/config/redis.js');
    const { disconnectDatabase } = await import('../../src/config/database.js');

    return {
      app,
      close: async () => {
        try {
          // Independent: a failed Redis quit must not skip the pg pool.
          const results = await Promise.allSettled([disconnectRedis(), disconnectDatabase()]);
          const failures = results.filter((result) => result.status === 'rejected');
          if (failures.length > 0) {
            throw new AggregateError(
              failures.map((failure) => failure.reason as unknown),
              'Fresh app teardown failed',
            );
          }
        } finally {
          vi.unstubAllEnvs();
        }
      },
    };
  } catch (err) {
    vi.unstubAllEnvs();
    throw err;
  }
}
