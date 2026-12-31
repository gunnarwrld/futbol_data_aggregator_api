import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import pinoHttp from 'pino-http';
import { config } from './config/index.js';
import { toCorsOrigin } from './config/corsOrigins.js';
import { logger } from './config/logger.js';
import { getReadiness } from './controllers/health.controller.js';
import { getMetrics } from './controllers/metrics.controller.js';
import { authenticateApiKey } from './middleware/authenticateApiKey.js';
import { httpMetrics } from './middleware/httpMetrics.js';
import { slidingWindowRateLimiter } from './middleware/slidingWindowRateLimiter.js';
import { errorHandler } from './middleware/errorHandler.js';
import { apiRouter } from './routes/index.js';
import { AppError } from './utils/AppError.js';

/**
 * Express application factory.
 *
 * Creates and configures the Express app with security, parsing,
 * compression, logging, API key auth, rate limiting, API routes, and error handling.
 *
 * `trust proxy` is set to TRUST_PROXY_HOPS when it is above 0, so `req.ip`
 * (the anonymous rate-limit key) is the client address the proxy saw.
 *
 * Middleware execution order matters:
 * 1. HTTP metrics (every request except /metrics, by route template)
 * 2. Security headers (helmet)
 * 3. CORS (any origin, or the CORS_ORIGINS allowlist; no credentials)
 * 4. Compression
 * 5. Body parsing
 * 6. Request logging
 * 7. Health checks and metrics (exempt from auth and rate limiting so probes stay cheap)
 * 8. API Key Authentication (extracts x-api-key → req.apiKey)
 * 9. Sliding Window Rate Limiting (Redis-backed, tier-aware)
 * 10. API routes
 * 11. 404 catch-all
 * 12. Global error handler
 */
const app = express();

// A hop count, never `true`: with `true` Express trusts every
// X-Forwarded-For entry, so any client could pick its own rate-limit key.
if (config.TRUST_PROXY_HOPS > 0) {
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
}

/* ── 1. HTTP Metrics ─────────────────────────────────────── */
// First, so the duration covers the whole stack and early exits (CORS
// preflights, body-parser 400s) are counted too.
app.use(httpMetrics);

/* ── 2. Security Headers ─────────────────────────────────── */
app.use(helmet());

/* ── 3. CORS ─────────────────────────────────────────────── */
// No `credentials`: clients authenticate with the x-api-key header, not cookies.
app.use(
  cors({
    origin: toCorsOrigin(config.CORS_ORIGINS),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Api-Key'],
    maxAge: 86400, // 24 hours
  }),
);

/* ── 4. Compression ──────────────────────────────────────── */
app.use(compression());

/* ── 5. Body Parsing ─────────────────────────────────────── */
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

/* ── 6. Request Logging ──────────────────────────────────── */
// Probes and scrapes run every few seconds; logging them would drown the rest.
const UNLOGGED_URLS = new Set(['/health', '/health/ready', '/metrics']);

app.use(
  pinoHttp.default({
    logger,
    autoLogging: {
      ignore: (req: { url?: string }) => UNLOGGED_URLS.has(req.url ?? ''),
    },
    customLogLevel: (_req: unknown, res: { statusCode?: number }, err: unknown) => {
      if (err ?? (res.statusCode && res.statusCode >= 500)) return 'error';
      if (res.statusCode && res.statusCode >= 400) return 'warn';
      return 'info';
    },
    serializers: {
      req: (req: { method?: string; url?: string }) => ({
        method: req.method,
        url: req.url,
      }),
      res: (res: { statusCode?: number }) => ({
        statusCode: res.statusCode,
      }),
    },
  }),
);

/* ── 7. Health Checks and Metrics ────────────────────────── */
// Registered before auth and the rate limiter. Orchestrators poll this
// often; counting those probes against the anonymous 50 req/hour budget
// marks a healthy process as rate-limited.
app.get('/health', (_req, res) => {
  res.status(200).json({
    success: true,
    data: {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    },
  });
});

// Readiness: Postgres and Redis answer. /health above stays the liveness check.
app.get('/health/ready', getReadiness);

// Prometheus scrape. 404 unless METRICS_TOKEN is set; then a bearer token.
app.get('/metrics', getMetrics);

/* ── 8. API Key Authentication ───────────────────────────── */
app.use(authenticateApiKey);

/* ── 9. Sliding Window Rate Limiting (Redis-backed) ──────── */
app.use(slidingWindowRateLimiter);

/* ── 10. API Routes ──────────────────────────────────────── */
app.use('/api', apiRouter);

/* ── 11. 404 Catch-All ───────────────────────────────────── */
app.all(/.*/, (req, _res, next) => {
  next(AppError.notFound(`Route ${req.method} ${req.originalUrl}`));
});

/* ── 12. Global Error Handler ────────────────────────────── */
app.use(errorHandler);

export { app };
