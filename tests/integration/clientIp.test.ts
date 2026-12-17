import request from 'supertest';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importAppWithEnv, type FreshApp } from './freshApp.js';

let fresh: FreshApp | undefined;
let app: Express;

beforeAll(async () => {
  fresh = await importAppWithEnv({ TRUST_PROXY_HOPS: '0', CORS_ORIGINS: '' });
  app = fresh.app;
});

afterAll(async () => {
  await fresh?.close();
});

describe('client IP without a trusted proxy (TRUST_PROXY_HOPS=0)', () => {
  it('ignores a spoofed X-Forwarded-For and keeps one rate-limit bucket', async () => {
    const first = await request(app).get('/api/v1/leagues').set('X-Forwarded-For', '198.51.100.1');
    const second = await request(app).get('/api/v1/leagues').set('X-Forwarded-For', '198.51.100.2');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers['x-ratelimit-remaining']).toBe('49');
    expect(second.headers['x-ratelimit-remaining']).toBe('48');
  });
});

describe('CORS without an allowlist', () => {
  it('allows any origin on a preflight and does not allow credentials', async () => {
    const response = await request(app)
      .options('/api/v1/leagues')
      .set('Origin', 'https://anywhere.example')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'x-api-key');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('*');
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    expect(response.headers['access-control-allow-headers']).toContain('X-Api-Key');
  });

  it('does not allow credentials on a simple request', async () => {
    const response = await request(app)
      .get('/api/v1/leagues')
      .set('Origin', 'https://anywhere.example');

    expect(response.headers['access-control-allow-origin']).toBe('*');
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });
});
