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
    eval: vi.fn(),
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

/**
 * Emulates the compare-and-set script against the mocked GET and SETEX, so
 * the existing assertions on `setex` describe what the script would write.
 */
function mockSetIfVersionScript(): void {
  vi.mocked(redis.eval).mockImplementation((async (
    _script: string,
    _numKeys: number,
    versionKey: string,
    cacheKey: string,
    version: string,
    ttl: string,
    body: string,
  ) => {
    const current = await redis.get(versionKey);
    if (current === null || current !== version) return 0;
    await redis.setex(cacheKey, Number(ttl), body);
    return 1;
  }) as unknown as typeof redis.eval);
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
    mockSetIfVersionScript();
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

  it('does not store a response when invalidation lands between the version check and the write', async () => {
    // One Redis keyspace: an INCR is injected right before the next write command.
    let version = '1';
    let invalidateBeforeWrite = false;
    const stored = new Map<string, string>();
    const bumpIfArmed = () => {
      if (invalidateBeforeWrite) {
        invalidateBeforeWrite = false;
        version = String(Number(version) + 1);
      }
    };
    get.mockImplementation(async (key) =>
      String(key) === 'cachever:leagues' ? version : (stored.get(String(key)) ?? null),
    );
    setex.mockImplementation((async (key: string, _ttl: number, value: string) => {
      bumpIfArmed();
      stored.set(key, value);
      return 'OK';
    }) as unknown as typeof redis.setex);
    vi.mocked(redis.eval).mockImplementation((async (
      _script: string,
      _numKeys: number,
      _versionKey: string,
      cacheKey: string,
      expected: string,
      _ttl: string,
      body: string,
    ) => {
      bumpIfArmed();
      if (version !== expected) return 0;
      stored.set(cacheKey, body);
      return 1;
    }) as unknown as typeof redis.eval);
    const res = createRes(200);

    await cacheMiddleware(120, 'leagues')(
      { method: 'GET', originalUrl: '/api/v1/leagues' } as Request,
      res as unknown as Response,
      vi.fn() as NextFunction,
    );
    invalidateBeforeWrite = true;
    res.json({ success: true, data: ['stale'] });
    await vi.waitFor(() => {
      expect(invalidateBeforeWrite).toBe(false);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(version).toBe('2');
    expect(stored.size).toBe(0);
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
  const set = vi.mocked(redis.set);
  const keys = vi.mocked(redis.keys);
  const del = vi.mocked(redis.del);

  beforeEach(() => {
    vi.clearAllMocks();
    set.mockResolvedValue('OK');
  });

  it('sets a fresh family version and never calls KEYS', async () => {
    await invalidateCache('matches:*');
    await invalidateCache('matches:*');

    expect(set).toHaveBeenCalledTimes(2);
    const [first, second] = set.mock.calls.map(([key, value]) => [key, value] as const);
    expect(first?.[0]).toBe('cachever:matches');
    expect(second?.[0]).toBe('cachever:matches');
    expect(first?.[1]).toMatch(/^[0-9a-f]{16}$/);
    expect(second?.[1]).not.toBe(first?.[1]);
    expect(keys).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('bypasses a failed family until a version bump succeeds', async () => {
    mockCacheReads({ cached: JSON.stringify({ success: true, data: 'old' }) });
    const read = async (prefix: string): Promise<unknown> => {
      const res = createRes();
      const next = vi.fn();
      await cacheMiddleware(30, prefix)(
        { method: 'GET', originalUrl: '/api/v1/' + prefix } as Request,
        res as unknown as Response,
        next,
      );
      if (prefix.startsWith('matches') && res.headers.get('X-Cache') !== 'HIT')
        expect(next).toHaveBeenCalledOnce();
      return res.headers.get('X-Cache');
    };
    set.mockRejectedValue(new Error('down'));
    await invalidateCache('matches:*');
    expect(await read('matches:live')).toBe('BYPASS');
    expect(await read('matches')).toBe('BYPASS');
    expect(set).toHaveBeenCalledTimes(2);
    expect(await read('teams')).toBe('HIT');
    set.mockResolvedValue('OK');
    await invalidateCache('matches:*');
    mockCacheReads({ cached: null });
    expect(await read('matches')).toBe('MISS');
    mockCacheReads({ cached: JSON.stringify({ success: true, data: 'new' }) });
    expect(await read('matches:live')).toBe('HIT');
  });

  it('swallows Redis errors', async () => {
    set.mockRejectedValue(new Error('set failed'));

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

  it('keeps numeric-looking text filters distinct in either order', () => {
    const allowed = ['page', 'limit', 'name'];
    const zeroPadded = buildCacheKey(
      'teams',
      { originalUrl: '/api/v1/teams?name=01' },
      '1',
      allowed,
    );
    const plain = buildCacheKey('teams', { originalUrl: '/api/v1/teams?name=1' }, '1', allowed);

    expect(zeroPadded).toBe('teams:v1:/api/v1/teams?name=01');
    expect(plain).toBe('teams:v1:/api/v1/teams?name=1');
    expect(
      buildCacheKey('teams', { originalUrl: '/api/v1/teams?page=01&name=007' }, '1', allowed),
    ).toBe('teams:v1:/api/v1/teams?name=007&page=1');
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

  it('creates a fresh version when the family has no version yet', async () => {
    get.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    set.mockResolvedValue('OK');

    const version = await namespaceVersion('matches:live');

    expect(version).toMatch(/^[0-9a-f]{16}$/);
    expect(set).toHaveBeenCalledWith('cachever:matches', version, 'NX');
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
