import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

interface FakePipeline {
  zremrangebyscore: ReturnType<typeof vi.fn>;
  zadd: ReturnType<typeof vi.fn>;
  zcard: ReturnType<typeof vi.fn>;
  expire: ReturnType<typeof vi.fn>;
  exec: ReturnType<typeof vi.fn>;
}

const counts = new Map<string, number>();
let lastKey = '';

const pipeline: FakePipeline = {
  zremrangebyscore: vi.fn(),
  zadd: vi.fn(),
  zcard: vi.fn(),
  expire: vi.fn(),
  exec: vi.fn(),
};

vi.mock('../../src/config/redis.js', () => ({
  redis: {
    pipeline: vi.fn(() => pipeline),
    zrem: vi.fn().mockResolvedValue(1),
    on: vi.fn(),
  },
  disconnectRedis: vi.fn(),
}));

vi.mock('../../src/config/database.js', () => ({
  prisma: {},
  disconnectDatabase: vi.fn(),
}));

async function loadApp(hops: string) {
  process.env.TRUST_PROXY_HOPS = hops;
  vi.resetModules();
  const { app } = await import('../../src/app.js');
  return app;
}

describe('trust proxy and CORS', () => {
  beforeEach(() => {
    counts.clear();
    lastKey = '';
    vi.clearAllMocks();
    pipeline.zremrangebyscore.mockReturnValue(pipeline);
    pipeline.zadd.mockImplementation((key: string) => {
      lastKey = key;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return pipeline;
    });
    pipeline.zcard.mockReturnValue(pipeline);
    pipeline.expire.mockReturnValue(pipeline);
    pipeline.exec.mockImplementation(() => [
      [null, 1],
      [null, 1],
      [null, counts.get(lastKey) ?? 0],
      [null, 1],
    ]);
  });

  afterEach(() => {
    delete process.env.TRUST_PROXY_HOPS;
    vi.resetModules();
  });

  it('does not send Access-Control-Allow-Credentials on a CORS preflight', async () => {
    const app = await loadApp('0');

    const response = await request(app)
      .options('/api/v1/leagues')
      .set('Origin', 'https://example.com')
      .set('Access-Control-Request-Method', 'GET');

    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    expect(response.headers['access-control-allow-origin']).toBe('https://example.com');
  });

  it('keeps one anonymous bucket when TRUST_PROXY_HOPS is 0 and X-Forwarded-For is forged', async () => {
    const app = await loadApp('0');

    const first = await request(app)
      .get('/api/v1/does-not-exist')
      .set('X-Forwarded-For', '1.2.3.4');
    const second = await request(app)
      .get('/api/v1/does-not-exist')
      .set('X-Forwarded-For', '5.6.7.8');

    expect(first.headers['x-ratelimit-remaining']).toBe('49');
    expect(second.headers['x-ratelimit-remaining']).toBe('48');
    expect([...counts.keys()]).toEqual(['ratelimit:ip:127.0.0.1']);
  });

  it('uses only the last X-Forwarded-For hop when TRUST_PROXY_HOPS is 1', async () => {
    const app = await loadApp('1');

    const first = await request(app)
      .get('/api/v1/does-not-exist')
      .set('X-Forwarded-For', '9.9.9.9, 1.1.1.1');
    const sameLastHop = await request(app)
      .get('/api/v1/does-not-exist')
      .set('X-Forwarded-For', '8.8.8.8, 1.1.1.1');
    const otherLastHop = await request(app)
      .get('/api/v1/does-not-exist')
      .set('X-Forwarded-For', '9.9.9.9, 2.2.2.2');

    expect(first.headers['x-ratelimit-remaining']).toBe('49');
    expect(sameLastHop.headers['x-ratelimit-remaining']).toBe('48');
    expect(otherLastHop.headers['x-ratelimit-remaining']).toBe('49');
    expect([...counts.keys()].sort()).toEqual(['ratelimit:ip:1.1.1.1', 'ratelimit:ip:2.2.2.2']);
  });
});
