import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { importAppWithEnv, type FreshApp } from './freshApp.js';

const TOKEN = 'metrics-token-for-tests-0123456789abcdef';

describe('GET /metrics', () => {
  it('answers 404 when METRICS_TOKEN is unset', async () => {
    const response = await request(app).get('/metrics').set('Authorization', `Bearer ${TOKEN}`);

    expect(response.status).toBe(404);
    expect(response.text).not.toContain('http_requests_total');
  });

  describe('with METRICS_TOKEN set', () => {
    let fresh: FreshApp;

    beforeAll(async () => {
      fresh = await importAppWithEnv({ METRICS_TOKEN: TOKEN });
    });

    afterAll(async () => {
      await fresh.close();
    });

    it('answers 401 without a token', async () => {
      const response = await request(fresh.app).get('/metrics');

      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
      expect(response.body.success).toBe(false);
    });

    it('answers 401 with a wrong token or another scheme', async () => {
      const wrong = await request(fresh.app)
        .get('/metrics')
        .set('Authorization', `Bearer ${TOKEN.slice(0, -1)}x`);
      const short = await request(fresh.app).get('/metrics').set('Authorization', 'Bearer x');
      const basic = await request(fresh.app).get('/metrics').set('Authorization', `Basic ${TOKEN}`);

      expect(wrong.status).toBe(401);
      expect(short.status).toBe(401);
      expect(basic.status).toBe(401);
    });

    it('returns the registry in the Prometheus text format with the right token', async () => {
      const response = await request(fresh.app)
        .get('/metrics')
        .set('Authorization', `Bearer ${TOKEN}`);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('text/plain; version=0.0.4');
      expect(response.headers['x-ratelimit-limit']).toBeUndefined();
      expect(response.text).toContain('api_football_daily_remaining');
      expect(response.text).toContain('sync_job_runs_total');
      expect(response.text).toContain('process_cpu_user_seconds_total');
    });

    it('labels HTTP requests by route template and never counts /metrics', async () => {
      const id = '0b3c4f5e-1111-4222-8333-944455556666';
      await request(fresh.app).get(`/api/v1/matches/${id}`);
      await request(fresh.app).get('/api/v1/no-such-route/12345');
      await request(fresh.app).get('/health');

      const response = await request(fresh.app)
        .get('/metrics')
        .set('Authorization', `Bearer ${TOKEN}`);

      expect(response.text).toMatch(
        /http_requests_total\{method="GET",route="\/api\/v1\/matches\/:id",status_code="404"\} 1/,
      );
      expect(response.text).toMatch(
        /http_requests_total\{method="GET",route="unmatched",status_code="404"\} 1/,
      );
      expect(response.text).toMatch(
        /http_requests_total\{method="GET",route="\/health",status_code="200"\} 1/,
      );
      expect(response.text).toContain('http_request_duration_seconds_bucket');
      expect(response.text).not.toContain(id);
      expect(response.text).not.toContain('12345');
      expect(response.text).not.toContain('route="/metrics"');
    });
  });
});
