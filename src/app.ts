import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import pinoHttp from 'pino-http';
import { config } from './config/index.js';
import { toCorsOrigin } from './config/corsOrigins.js';
import { logger } from './config/logger.js';
import { authenticateApiKey } from './middleware/authenticateApiKey.js';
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
 * 1. Security headers (helmet)
 * 2. CORS (any origin, or the CORS_ORIGINS allowlist; no credentials)
 * 3. Compression
 * 4. Body parsing
 * 5. Request logging
 * 6. Health check (exempt from auth and rate limiting so probes stay cheap)
 * 7. API Key Authentication (extracts x-api-key → req.apiKey)
 * 8. Sliding Window Rate Limiting (Redis-backed, tier-aware)
 * 9. API routes
 * 10. 404 catch-all
 * 11. Global error handler
 */
const app = express();

// A hop count, never `true`: with `true` Express trusts every
// X-Forwarded-For entry, so any client could pick its own rate-limit key.
if (config.TRUST_PROXY_HOPS > 0) {
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
}

/* ── 1. Security Headers ─────────────────────────────────── */
app.use(helmet());

/* ── 2. CORS ─────────────────────────────────────────────── */
// No `credentials`: clients authenticate with the x-api-key header, not cookies.
app.use(
  cors({
    origin: toCorsOrigin(config.CORS_ORIGINS),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Api-Key'],
    maxAge: 86400, // 24 hours
  }),
);

/* ── 3. Compression ──────────────────────────────────────── */
app.use(compression());

/* ── 4. Body Parsing ─────────────────────────────────────── */
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

/* ── 5. Request Logging ──────────────────────────────────── */
app.use(
  pinoHttp.default({
    logger,
    autoLogging: {
      ignore: (req: { url?: string }) => req.url === '/health',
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

/* ── 6. Health Check ─────────────────────────────────────── */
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

/* ── 7. API Key Authentication ───────────────────────────── */
app.use(authenticateApiKey);

/* ── 8. Sliding Window Rate Limiting (Redis-backed) ──────── */
app.use(slidingWindowRateLimiter);

/* ── 9. API Routes ───────────────────────────────────────── */
app.use('/api', apiRouter);

/* ── 10. 404 Catch-All ───────────────────────────────────── */
app.all(/.*/, (req, _res, next) => {
  next(AppError.notFound(`Route ${req.method} ${req.originalUrl}`));
});

/* ── 11. Global Error Handler ────────────────────────────── */
app.use(errorHandler);

export { app };
