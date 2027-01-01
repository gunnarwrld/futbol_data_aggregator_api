import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type NextFunction, type Request, type Response } from 'express';
import express from 'express';
import request from 'supertest';
import { logger } from '../../src/config/logger.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { apiKeyService } from '../../src/services/apiKey.service.js';
import { authenticateApiKey } from '../../src/middleware/authenticateApiKey.js';

vi.mock('../../src/services/apiKey.service.js', () => ({
  apiKeyService: {
    validate: vi.fn(),
  },
}));

function createRes(): Response & { statusCode: number; body: unknown } {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as Response & { statusCode: number; body: unknown };
}

describe('authenticateApiKey', () => {
  const validate = vi.mocked(apiKeyService.validate);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('continues anonymously when no key is provided', async () => {
    const next = vi.fn();
    const req = { headers: {} } as Request;

    await authenticateApiKey(req, createRes(), next as NextFunction);

    expect(validate).not.toHaveBeenCalled();
    expect(req.apiKey).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('ignores a non-string header and stays anonymous', async () => {
    const next = vi.fn();
    const req = { headers: { 'x-api-key': ['fda_a', 'fda_b'] } } as unknown as Request;

    await authenticateApiKey(req, createRes(), next as NextFunction);

    expect(validate).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('rejects an invalid, expired, or revoked key', async () => {
    validate.mockResolvedValue(null);
    const next = vi.fn();
    const res = createRes();
    const req = { headers: { 'x-api-key': 'fda_missing' } } as unknown as Request;

    await authenticateApiKey(req, res, next as NextFunction);

    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({
      success: false,
      error: {
        message: 'Invalid, expired, or revoked API key',
        code: 'INVALID_API_KEY',
        statusCode: 401,
      },
    });
    expect(next).not.toHaveBeenCalled();
  });

  it.each([false, true])('attaches key metadata with isAdmin=%s', async (isAdmin) => {
    validate.mockResolvedValue({
      id: 'key-1',
      name: 'Mobile',
      tier: 'premium',
      rateLimit: 5000,
      isAdmin,
    } as Awaited<ReturnType<typeof apiKeyService.validate>>);
    const next = vi.fn();
    const req = { headers: { 'x-api-key': 'fda_valid' } } as unknown as Request;

    await authenticateApiKey(req, createRes(), next as NextFunction);

    expect(req.apiKey).toEqual({
      id: 'key-1',
      name: 'Mobile',
      tier: 'premium',
      rateLimit: 5000,
      isAdmin,
    });
    expect(next).toHaveBeenCalledOnce();
  });

  it('sends a 503 without logging the lookup error details', async () => {
    const app = express();
    app.use(authenticateApiKey);
    app.use(errorHandler);
    const warn = vi.spyOn(logger, 'warn');
    validate.mockRejectedValue(Object.assign(new Error('lookup diagnostic'), { code: 'P1001' }));
    try {
      const response = await request(app)
        .get('/')
        .set('x-api-key', 'test')
        .expect(503)
        .expect('Retry-After', '5');
      expect(response.body.error.code).toBe('DATABASE_UNAVAILABLE');
      expect(warn).toHaveBeenCalledWith(
        { stage: 'apiKeyLookup', errorName: 'Error', errorCode: 'P1001' },
        'Transient database error',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.each([Object.assign(new Error('unavailable'), { code: 'P1001' }), new Error('unexpected')])(
    'forwards a lookup failure without granting a tier: %s',
    async (failure) => {
      validate.mockRejectedValue(failure);
      const next = vi.fn();
      const req = { headers: { 'x-api-key': 'fda_valid' } } as unknown as Request;
      const res = createRes();

      await authenticateApiKey(req, res, next as NextFunction);

      expect(req.apiKey).toBeUndefined();
      expect(res.statusCode).toBe(0);
      expect(req.apiKeyLookupFailed).toBe(true);
      expect(next).toHaveBeenCalledWith(failure);
      expect(next).toHaveBeenCalledOnce();
    },
  );
});
