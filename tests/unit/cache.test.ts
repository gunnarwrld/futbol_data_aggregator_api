import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type NextFunction, type Request, type Response } from 'express';
import { redis } from '../../src/config/redis.js';
import {
  buildCacheKey,
  cacheFamily,
  cacheMiddleware,
  invalidateCache,
  isErrorResponseBody,
  MAX_CACHE_KEY_LENGTH,
  namespaceVersion,
  shouldStoreResponse,
} from '../../src/middleware/cache.js';

vi.mock('../../src/config/redis.js', () => ({
  redis: {
    get: vi.fn(),
    set: vi.fn().mockResolvedValue('OK'),
    setex: vi.fn().mockResolvedValue('OK'),
    incr: vi.fn().mockResolvedValue(2),
    del: vi.fn(),
    keys: vi.fn(),
  },
  disconnectRedis: vi.fn(),
}));

interface FakeResponse {
  statusCode: number;
  headers: Map<string, unknown>;
  json: (body: unknown) => FakeResponse;
  setHeader: (name: string, value: unknown) => void;
}

function createRes(statusCode = 200): FakeResponse {
  const res: FakeResponse = {
    statusCode,
    headers: new Map(),
    setHeader(name: string, value: unknown) {
      this.headers.set(name, value);
    },
    json(body: unknown) {
      void body;
      return this;
    },
  };
  return res;
}

function mockCacheReads(options: {
  version?: string | (() => string);
  cached?: string | null;
}): void {
  const get = vi.mocked(redis.get);
  get.mockImplementation(async (key) => {
    if (String(key).startsWith('cachever:')) {
      return typeof options.version === 'function' ? options.version() : (options.version ?? '1');
    }
    return options.cached ?? null;
  });
}

describe('cacheMiddleware', () => {
  const get = vi.mocked(redis.get);
  const set = vi.mocked(redis.set);
  const setex = vi.mocked(redis.setex);
  const keys = vi.mocked(redis.keys);

  beforeEach(() => {
    vi.clearAllMocks();
    set.mockResolvedValue('OK');
    setex.mockResolvedValue('OK');
    mockCacheReads({ cached: null });
  });

  it('does not cache non-GET requests', async () => {
    const next = vi.fn();
    const middleware = cacheMiddleware(30, 'leagues');

    await middleware(
      { method: 'POST', originalUrl: '/api/v1/leagues' } as Request,
      createRes() as unknown as Response,
      next as NextFunction,
    );

    expect(get).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('returns a hit without calling the controller', async () => {
    mockCacheReads({
      cached: JSON.stringify({ success: true, data: [{ id: '1' }] }),
    });
    const next = vi.fn();
    const res = createRes();
    const json = vi.spyOn(res, 'json');

    await cacheMiddleware(60, 'leagues')(
      { method: 'GET', originalUrl: '/api/v1/leagues' } as Request,
      res as unknown as Response,
      next as NextFunction,
    );

    expect(res.headers.get('X-Cache')).toBe('HIT');
    expect(json).toHaveBeenCalledWith({ success: true, data: [{ id: '1' }] });
    expect(next).not.toHaveBeenCalled();
  });

  it('stores a 2xx miss under a versioned canonical key', async () => {
    const next = vi.fn();
    const res = createRes(200);
    const req = { method: 'GET', originalUrl: '/api/v1/leagues?page=2' } as Request;

    await cacheMiddleware(120, 'leagues')(req, res as unknown as Response, next as NextFunction);
    const body = { success: true, data: [] };
    res.json(body);
    await vi.waitFor(() => {
      expect(setex).toHaveBeenCalledOnce();
    });

    expect(res.headers.get('X-Cache')).toBe('MISS');
    expect(next).toHaveBeenCalledOnce();
    expect(setex).toHaveBeenCalledWith(
      'leagues:v1:/api/v1/leagues?page=2',
      120,
      JSON.stringify(body),
    );
    expect(keys).not.toHaveBeenCalled();
  });

  it('does not store a response after the namespace version changes', async () => {
    let version = '1';
    mockCacheReads({
      version: () => version,
      cached: null,
    });
    const res = createRes(200);

    await cacheMiddleware(120, 'leagues')(
      { method: 'GET', originalUrl: '/api/v1/leagues' } as Request,
      res as unknown as Response,
      vi.fn() as NextFunction,
    );

    version = '2';
    res.json({ success: true, data: [] });
    await vi.waitFor(() => {
      expect(get.mock.calls.filter(([key]) => key === 'cachever:leagues').length).toBeGreaterThan(
        1,
      );
    });

    expect(setex).not.toHaveBeenCalled();
  });

  it('does not store error responses', async () => {
    const res = createRes(404);

    await cacheMiddleware()(
      { method: 'GET', originalUrl: '/api/v1/leagues/missing' } as Request,
      res as unknown as Response,
      vi.fn() as NextFunction,
    );
    res.json({ success: false });
    await Promise.resolve();

    expect(setex).not.toHaveBeenCalled();
  });

  it('fails open when Redis read throws', async () => {
    get.mockRejectedValue(new Error('redis down'));
    const next = vi.fn();

    await cacheMiddleware()(
      { method: 'GET', originalUrl: '/api/v1/leagues' } as Request,
      createRes() as unknown as Response,
      next as NextFunction,
    );

    expect(next).toHaveBeenCalledOnce();
  });

  it('still sends the response when the cache write fails', async () => {
    setex.mockRejectedValue(new Error('write failed'));
    const res = createRes();

    await cacheMiddleware()(
      { method: 'GET', originalUrl: '/api/v1/leagues' } as Request,
      res as unknown as Response,
      vi.fn() as NextFunction,
    );

    expect(() => res.json({ success: true })).not.toThrow();
    await vi.waitFor(() => {
      expect(setex).toHaveBeenCalledOnce();
    });
  });
});

describe('invalidateCache', () => {
  const incr = vi.mocked(redis.incr);
  const keys = vi.mocked(redis.keys);
  const del = vi.mocked(redis.del);

  beforeEach(() => {
    vi.clearAllMocks();
    incr.mockResolvedValue(2);
  });

  it('bumps the family version and never calls KEYS', async () => {
    await invalidateCache('matches:*');

    expect(incr).toHaveBeenCalledWith('cachever:matches');
    expect(keys).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('swallows Redis errors', async () => {
    incr.mockRejectedValue(new Error('incr failed'));

    await expect(invalidateCache('leagues:*')).resolves.toBeUndefined();
  });
});

describe('buildCacheKey', () => {
  it('treats query parameter order as the same key', () => {
    const left = buildCacheKey('leagues', { originalUrl: '/api/v1/leagues?b=2&a=1' }, '1');
    const right = buildCacheKey('leagues', { originalUrl: '/api/v1/leagues?a=1&b=2' }, '1');

    expect(left).toBe(right);
    expect(left).toBe('leagues:v1:/api/v1/leagues?a=1&b=2');
  });

  it('normalises numeric values and drops unknown parameters when an allow-list is set', () => {
    const key = buildCacheKey(
      'leagues',
      { originalUrl: '/api/v1/leagues?page=01&limit=2&unused=yes' },
      '3',
      ['page', 'limit'],
    );

    expect(key).toBe('leagues:v3:/api/v1/leagues?limit=2&page=1');
  });

  it('caps oversized keys with a digest', () => {
    const longValue = 'x'.repeat(MAX_CACHE_KEY_LENGTH);
    const key = buildCacheKey('leagues', { originalUrl: `/api/v1/leagues?q=${longValue}` }, '1');

    expect(key.length).toBeLessThanOrEqual(MAX_CACHE_KEY_LENGTH);
    expect(key.startsWith('leagues:v1:h:')).toBe(true);
  });
});

describe('namespaceVersion and cacheFamily', () => {
  const get = vi.mocked(redis.get);
  const set = vi.mocked(redis.set);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps live prefixes and glob patterns onto the resource family', () => {
    expect(cacheFamily('matches:live')).toBe('matches');
    expect(cacheFamily('matches:*')).toBe('matches');
    expect(cacheFamily('leagues')).toBe('leagues');
  });

  it('creates version 1 when the family has no version yet', async () => {
    get.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    set.mockResolvedValue('OK');

    await expect(namespaceVersion('matches:live')).resolves.toBe('1');
    expect(set).toHaveBeenCalledWith('cachever:matches', '1', 'NX');
  });
});

describe('cache response predicates', () => {
  const databaseError = {
    success: false,
    error: { message: 'Database error', code: 'DATABASE_ERROR', statusCode: 500 },
  };

  it('treats a DATABASE_ERROR envelope as an error body', () => {
    expect(isErrorResponseBody(databaseError)).toBe(true);
    expect(shouldStoreResponse(200, databaseError)).toBe(false);
    expect(shouldStoreResponse(500, databaseError)).toBe(false);
  });

  it('stores a 2xx success envelope and skips other statuses', () => {
    const body = { success: true, data: [] };
    expect(shouldStoreResponse(200, body)).toBe(true);
    expect(shouldStoreResponse(201, body)).toBe(true);
    expect(shouldStoreResponse(503, body)).toBe(false);
  });
});
