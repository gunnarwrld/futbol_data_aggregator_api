import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { UnrecoverableError } from 'bullmq';

vi.mock('../../src/config/redis.js', () => ({
  redis: {
    pipeline: vi.fn(() => ({
      zremrangebyscore: vi.fn().mockReturnThis(),
      zadd: vi.fn().mockReturnThis(),
      zcard: vi.fn().mockReturnThis(),
      expire: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([
        [null, 1],
        [null, 1],
        [null, 1],
        [null, 1],
      ]),
    })),
    zrem: vi.fn().mockResolvedValue(1),
    on: vi.fn(),
  },
  disconnectRedis: vi.fn(),
}));

vi.mock('../../src/config/database.js', () => ({
  prisma: {},
  disconnectDatabase: vi.fn(),
}));

vi.mock('../../src/repositories/syncStatus.repository.js', () => ({
  syncStatusRepository: { recordSuccess: vi.fn(), recordFailure: vi.fn() },
}));

const fetchMock = vi.fn();

async function loadApp(token?: string) {
  if (token === undefined) delete process.env.METRICS_TOKEN;
  else process.env.METRICS_TOKEN = token;
  vi.resetModules();
  return import('../../src/app.js');
}

describe('metrics', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.METRICS_TOKEN;
    vi.resetModules();
  });

  it('answers 404 on GET /metrics when METRICS_TOKEN is unset', async () => {
    const { app } = await loadApp();

    const response = await request(app).get('/metrics');

    expect(response.status).toBe(404);
    expect(response.headers['x-ratelimit-limit']).toBeUndefined();
  });

  it('rejects GET /metrics without the bearer token when METRICS_TOKEN is set', async () => {
    const { app } = await loadApp('metrics-secret');

    const response = await request(app).get('/metrics');

    expect(response.status).toBe(401);
  });

  it('returns Prometheus text when the bearer token matches', async () => {
    const { app } = await loadApp('metrics-secret');

    await request(app).get('/health');
    const response = await request(app)
      .get('/metrics')
      .set('Authorization', 'Bearer metrics-secret');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/plain/);
    expect(response.text).toContain('http_requests_total');
    expect(response.text).not.toMatch(/\/api\/v1\/matches\/[0-9a-f-]{8,}/);
  });

  it('records football-data.org quota headers when they are present', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 2021,
          name: 'Premier League',
          area: { name: 'England' },
          currentSeason: { startDate: '2026-08-21', endDate: '2027-05-30' },
        }),
        {
          status: 200,
          headers: {
            'X-Requests-Available-Minute': '7',
            'X-RequestCounter-Reset': '42',
          },
        },
      ),
    );

    const { footballData } = await import('../../src/integrations/footballData.js');
    const { metricsRegistry } = await import('../../src/config/metrics.js');

    await footballData.getCompetition(2021);

    const body = await metricsRegistry.metrics();
    expect(body).toContain('football_data_requests_available_minute 7');
    expect(body).toContain('football_data_request_counter_reset 42');
    expect(body).toContain('football_data_requests_total');
    expect(body).not.toContain('/competitions/2021');
  });

  it('does not fail an upstream call when quota headers are missing', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 2021,
          name: 'Premier League',
          area: { name: 'England' },
          currentSeason: { startDate: '2026-08-21', endDate: '2027-05-30' },
        }),
        { status: 200 },
      ),
    );

    const { footballData } = await import('../../src/integrations/footballData.js');

    await expect(footballData.getCompetition(2021)).resolves.toMatchObject({ id: 2021 });
  });

  it('increments sync_job_runs_total when a sync job fails', async () => {
    const { runSyncJob } = await import('../../src/services/syncJob.js');
    const { metricsRegistry } = await import('../../src/config/metrics.js');
    const { SyncFailedError } = await import('../../src/services/syncFailure.js');
    const { syncStatusRepository } =
      await import('../../src/repositories/syncStatus.repository.js');
    vi.mocked(syncStatusRepository.recordFailure).mockResolvedValue();

    const failure = new SyncFailedError('matches', 'PROVIDER_ERROR', { synced: 0, errors: 1 });
    await expect(runSyncJob('matches', () => Promise.reject(failure))).rejects.toBe(failure);

    const body = await metricsRegistry.metrics();
    expect(body).toContain('sync_job_runs_total{queue="matches",result="failed"} 1');
    expect(UnrecoverableError).toBeDefined();
  });

  it('leaves GET /health unchanged', async () => {
    const { app } = await loadApp();

    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe('ok');
    expect(response.headers['x-ratelimit-limit']).toBeUndefined();
  });

  it('labels a failed request with the full route template', async () => {
    const { app } = await loadApp('scrape-token');

    // The mocked database has no match model, so the handler fails.
    await request(app).get('/api/v1/matches/some-id');
    const scrape = await request(app).get('/metrics').set('Authorization', 'Bearer scrape-token');

    expect(scrape.text).toContain(
      'http_requests_total{route="/api/v1/matches/:id",status_class="5xx"} 1',
    );
  });
});
