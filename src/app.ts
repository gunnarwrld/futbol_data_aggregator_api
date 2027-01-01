import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import pinoHttp from 'pino-http';
import { logger } from './config/logger.js';
import { authenticateApiKey } from './middleware/authenticateApiKey.js';
import { slidingWindowRateLimiter } from './middleware/slidingWindowRateLimiter.js';
import { errorHandler } from './middleware/errorHandler.js';
import { apiRouter } from './routes/index.js';
import { AppError } from './utils/AppError.js';
import { config } from './config/index.js';
import { httpMetricsMiddleware, metricsHandler } from './config/metrics.js';

/**
 * Express application factory.
 *
 * Creates and configures the Express app with security, parsing,
 * compression, logging, API key auth, rate limiting, API routes, and error handling.
 *
 * Middleware execution order matters:
 * 1. Security headers (helmet)
 * 2. CORS
 * 3. Compression
 * 4. HTTP metrics
 * 5. Request logging
 * 6. Health and metrics endpoints (exempt from API key auth and rate limiting)
 * 7. API key authentication
 * 8. Sliding window rate limiting (Redis-backed, tier-aware)
 * 9. JSON and form parsing
 * 10. API routes
 * 11. 404 catch-all
 * 12. Global error handler
 */
const app = express();

// Hop count only. `true` would trust every X-Forwarded-For value a client sends.
app.set('trust proxy', config.TRUST_PROXY_HOPS);

/* ── 1. Security Headers ─────────────────────────────────── */
app.use(helmet());

/* ── 2. CORS ─────────────────────────────────────────────── */
app.use(
  cors({
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Api-Key'],
    maxAge: 86400, // 24 hours
  }),
);

/* ── 3. Compression ──────────────────────────────────────── */
app.use(compression());

/* ── 4. HTTP Metrics ─────────────────────────────────────── */
app.use(httpMetricsMiddleware);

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

/* ── 6. Health and Metrics ─────────────────────────────────────── */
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

// Closed unless METRICS_TOKEN is set. Kept off the anonymous rate limit like /health.
app.get('/metrics', (req, res, next) => {
  metricsHandler(req, res).catch(next);
});

/* ── 7. API Key Authentication ───────────────────────────── */
app.use(authenticateApiKey);

/* ── 8. Sliding Window Rate Limiting (Redis-backed) ──────── */
app.use(slidingWindowRateLimiter);

/* ── 9. Body Parsing ─────────────────────────────────────── */
const bodyLimit = '16kb';
app.use(express.json({ limit: bodyLimit }));
app.use(express.urlencoded({ extended: true, limit: bodyLimit }));

// Keep raw request bodies out of parser error logs and responses.
const handleBodyError: ErrorRequestHandler = (err: unknown, _req, _res, next) => {
  if (err instanceof Error && 'type' in err) {
    if (err.type === 'entity.too.large' || err.type === 'parameters.too.many') {
      next(new AppError('Request body too large', 413, 'PAYLOAD_TOO_LARGE'));
      return;
    }
    if (err.type === 'entity.parse.failed') {
      next(AppError.badRequest('Malformed request body'));
      return;
    }
  }
  next(err);
};
app.use(handleBodyError);

/* ── 10. API Routes ───────────────────────────────────────── */
app.use('/api', apiRouter);

/* ── 11. 404 Catch-All ───────────────────────────────────── */
app.all(/.*/, (req, _res, next) => {
  next(AppError.notFound(`Route ${req.method} ${req.originalUrl}`));
});

/* ── 12. Global Error Handler ────────────────────────────── */
app.use(errorHandler);

export { app };
