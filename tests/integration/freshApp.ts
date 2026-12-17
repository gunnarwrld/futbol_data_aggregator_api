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
 */
export async function importAppWithEnv(env: Record<string, string>): Promise<FreshApp> {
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
      await disconnectRedis();
      await disconnectDatabase();
      vi.unstubAllEnvs();
    },
  };
}
