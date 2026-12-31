import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/app.js';
import { prisma } from '../../src/config/database.js';
import { redis } from '../../src/config/redis.js';

describe('GET /health/ready', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers 200 when Postgres and Redis respond, without consuming the rate limit', async () => {
    const response = await request(app).get('/health/ready');

    expect(response.status).toBe(200);
    expect(response.headers['x-ratelimit-limit']).toBeUndefined();
    expect(response.body).toEqual({
      success: true,
      data: { status: 'ready', checks: { database: 'ok', redis: 'ok' } },
    });
  });

  it('answers 503 naming the database when Postgres fails, without the error', async () => {
    vi.spyOn(prisma, '$queryRaw').mockRejectedValue(
      new Error('connect ECONNREFUSED postgresql://futbol:secret@db:5432'),
    );

    const response = await request(app).get('/health/ready');

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      success: false,
      data: { status: 'not_ready', checks: { database: 'fail', redis: 'ok' } },
    });
    expect(response.text).not.toContain('ECONNREFUSED');
    expect(response.text).not.toContain('secret');
  });

  it('answers 503 naming Redis when PING fails', async () => {
    vi.spyOn(redis, 'ping').mockRejectedValue(new Error('Connection is closed.'));

    const response = await request(app).get('/health/ready');

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      success: false,
      data: { status: 'not_ready', checks: { database: 'ok', redis: 'fail' } },
    });
    expect(response.text).not.toContain('Connection is closed');
  });
});
