import dotenv from 'dotenv';
import { z } from 'zod';
import { syncLeagueIdsSchema } from './syncLeagueIds.js';

dotenv.config();

/**
 * Environment variable schema — validated at startup to fail fast
 * on misconfiguration rather than at runtime.
 */
const envSchema = z.object({
  /* ── Server ────────────────────────────────────────────── */
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  CORS_ORIGINS: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(3000),

  /* ── Database (PostgreSQL via Prisma) ──────────────────── */
  DATABASE_URL: z.url(),

  /* ── Redis ─────────────────────────────────────────────── */
  REDIS_URL: z.url().default('redis://localhost:6379'),

  /* ── football-data.org ─────────────────────────────────── */
  // Trimmed so a key pasted with whitespace is not refused by the provider.
  FOOTBALL_DATA_API_KEY: z.string().trim().min(1),
  FOOTBALL_DATA_BASE_URL: z.url().default('https://api.football-data.org/v4'),

  /**
   * football-data.org competition ids to sync. Comma-separated. Empty syncs nothing.
   * Default is Premier League (2021), La Liga (2014) and the Champions League (2001).
   */
  SYNC_LEAGUE_IDS: syncLeagueIdsSchema,

  /* ── Rate Limiting ─────────────────────────────────────── */
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(100),
  /**
   * How many reverse-proxy hops to trust when reading the client IP.
   * 0 ignores X-Forwarded-For. Never set this from a boolean true: a client
   * could then spoof the header and take a new rate-limit bucket.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),

  /**
   * Bearer token for GET /metrics. Unset keeps the route closed with 404.
   */
  METRICS_TOKEN: z.string().optional(),

  /* ── Logging ───────────────────────────────────────────── */
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

/**
 * Validated and typed configuration object.
 * Throws a descriptive ZodError at startup if any variable is missing or invalid.
 */
const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error(
    '❌ Invalid environment variables:\n',
    // Flattened field names are the startup diagnostic this process prints.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    parsed.error.flatten().fieldErrors,
  );
  process.exit(1);
}

export const config = Object.freeze(parsed.data);

export type Config = z.infer<typeof envSchema>;
