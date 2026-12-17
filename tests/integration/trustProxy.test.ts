import request from 'supertest';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importAppWithEnv, type FreshApp } from './freshApp.js';

let fresh: FreshApp | undefined;
let app: Express;

beforeAll(async () => {
  fresh = await importAppWithEnv({
    TRUST_PROXY_HOPS: '1',
    CORS_ORIGINS: 'https://allowed.example',
  });
  app = fresh.app;
});

afterAll(async () => {
  await fresh?.close();
});

describe('client IP behind one trusted proxy (TRUST_PROXY_HOPS=1)', () => {
  it('gives clients with different X-Forwarded-For addresses separate buckets', async () => {
    const first = await request(app).get('/api/v1/leagues').set('X-Forwarded-For', '198.51.100.1');
    const second = await request(app).get('/api/v1/leagues').set('X-Forwarded-For', '198.51.100.2');
    const firstAgain = await request(app)
      .get('/api/v1/leagues')
      .set('X-Forwarded-For', '198.51.100.1');

    expect(first.headers['x-ratelimit-remaining']).toBe('49');
    expect(second.headers['x-ratelimit-remaining']).toBe('49');
    expect(firstAgain.headers['x-ratelimit-remaining']).toBe('48');
  });

  it('uses only the hop added by the proxy, not addresses the client prepended', async () => {
    const first = await request(app)
      .get('/api/v1/leagues')
      .set('X-Forwarded-For', '10.0.0.1, 198.51.100.1');
    const second = await request(app)
      .get('/api/v1/leagues')
      .set('X-Forwarded-For', '10.0.0.2, 198.51.100.1');

    expect(first.headers['x-ratelimit-remaining']).toBe('49');
    expect(second.headers['x-ratelimit-remaining']).toBe('48');
  });
});

describe('CORS with an allowlist', () => {
  it('echoes a listed origin without allowing credentials', async () => {
    const response = await request(app)
      .options('/api/v1/leagues')
      .set('Origin', 'https://allowed.example')
      .set('Access-Control-Request-Method', 'GET');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('https://allowed.example');
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('sends no Access-Control-Allow-Origin for an origin that is not listed', async () => {
    const preflight = await request(app)
      .options('/api/v1/leagues')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'GET');
    const simple = await request(app).get('/api/v1/leagues').set('Origin', 'https://evil.example');

    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
    expect(simple.headers['access-control-allow-origin']).toBeUndefined();
    expect(simple.headers['access-control-allow-credentials']).toBeUndefined();
  });
});
