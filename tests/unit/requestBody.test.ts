import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../../src/app.js';

vi.mock('../../src/config/database.js', () => ({ prisma: {} }));
vi.mock('../../src/services/apiKey.service.js', () => ({
  apiKeyService: {
    validate: vi.fn(async (key: string) =>
      key === 'invalid' ? null : { id: 'test', rateLimit: 123 },
    ),
  },
}));
vi.mock('../../src/config/redis.js', () => ({
  redis: {
    pipeline: () => ({
      zremrangebyscore: vi.fn(),
      zadd: vi.fn(),
      zcard: vi.fn(),
      expire: vi.fn(),
      exec: async () => [
        [null, 0],
        [null, 1],
        [null, 1],
        [null, 1],
      ],
    }),
  },
}));

describe('request body limits', () => {
  it.each(['json', 'form'])(
    'limits keyed %s requests after assigning the correct tier',
    async (type) => {
      const response = await request(app)
        .post('/api/v1/leagues')
        .set('x-api-key', 'test')
        .type(type)
        .send({ name: 'x'.repeat(16 * 1024) });
      expect(response.status).toBe(413);
      expect(response.headers['x-ratelimit-limit']).toBe('123');
      expect(response.body).toEqual({
        success: false,
        error: { message: expect.any(String), code: 'PAYLOAD_TOO_LARGE', statusCode: 413 },
      });
    },
  );
  it('counts malformed JSON against the anonymous budget', async () => {
    const response = await request(app).post('/api/v1/leagues').type('json').send('{');
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('BAD_REQUEST');
    expect(response.headers['x-ratelimit-limit']).toBe('50');
  });
  it('rejects invalid keys before reading JSON', async () => {
    await request(app)
      .post('/api/v1/leagues')
      .set('x-api-key', 'invalid')
      .type('json')
      .send('{')
      .expect(401);
  });
});
