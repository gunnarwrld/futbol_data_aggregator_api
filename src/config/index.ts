import dotenv from 'dotenv';
import { z } from 'zod';
import { syncLeagueIdsSchema } from './syncLeagueIds.js';
import { syncSeasonSchema } from './syncSeason.js';
import { corsOriginsSchema } from './corsOrigins.js';

dotenv.config();

/**
 * Environment variable schema — validated at startup to fail fast
 * on misconfiguration rather than at runtime.
 */
const envSchema = z.object({
  /* ── Server ────────────────────────────────────────────── */
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),

  /**
   * Number of reverse proxies in front of the app whose X-Forwarded-For
   * entry Express should trust when it derives `req.ip`. 0 ignores the header.
   * Never use `true`: any client could then spoof its IP.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),

  /**
   * Browser origins allowed by CORS. Comma-separated. Empty allows any origin.
   */
  CORS_ORIGINS: corsOriginsSchema,

  /**
   * Most Socket.io connections this instance accepts at once.
   * Over the cap the handshake is refused; `SERVER_FULL` is the message in
   * the response body.
   */
  SOCKET_MAX_CONNECTIONS: z.coerce.number().int().positive().default(1000),

  /* ── Database (PostgreSQL via Prisma) ──────────────────── */
  DATABASE_URL: z.url(),

  /* ── Redis ─────────────────────────────────────────────── */
  REDIS_URL: z.url().default('redis://localhost:6379'),

  /* ── API-Football ──────────────────────────────────────── */
  // Trimmed so a key pasted with whitespace fails here, not as an upstream 403.
  API_FOOTBALL_KEY: z.string().trim().min(1),
  API_FOOTBALL_BASE_URL: z.url().default('https://v3.football.api-sports.io'),

  /**
   * Per-attempt timeout for API-Football requests, including the body read.
   * A hung connection then fails the attempt instead of stalling a sync job.
   */
  API_FOOTBALL_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(10_000),

  /**
   * API-Football league IDs to sync. Comma-separated. Empty syncs nothing.
   * Default is Premier League (39), La Liga (140), and the Champions League (2).
   */
  SYNC_LEAGUE_IDS: syncLeagueIdsSchema,

  /**
   * API-Football season year for team and match sync. The Free plan
   * only serves 2022–2024, so this defaults to 2024 when unset.
   */
  SYNC_SEASON: syncSeasonSchema,

  /* ── Rate Limiting ─────────────────────────────────────── */
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(100),

  /* ── Metrics ───────────────────────────────────────────── */
  /**
   * Bearer token for `GET /metrics`, at least 32 characters. Unset or blank
   * disables the endpoint (404), so nothing is exposed by default.
   */
  METRICS_TOKEN: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(32).optional(),
  ),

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
