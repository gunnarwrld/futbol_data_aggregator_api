import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config/index.js';
import { logger } from '../../src/config/logger.js';
import {
  apiFootballDailyLimit,
  apiFootballDailyRemaining,
  apiFootballMinuteLimit,
  apiFootballMinuteRemaining,
  metricsRegistry,
} from '../../src/config/metrics.js';
import { apiFootball } from '../../src/integrations/apiFootball.js';

const fetchMock = vi.fn();

function envelope(): Record<string, unknown> {
  return {
    get: 'fixtures',
    parameters: {},
    errors: [],
    results: 0,
    paging: { current: 1, total: 1 },
    response: [],
  };
}

function response(status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(status === 200 ? envelope() : { message: 'upstream' }), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const QUOTA_HEADERS = {
  'x-ratelimit-requests-remaining': '42',
  'x-ratelimit-requests-limit': '100',
  'X-RateLimit-Remaining': '9',
  'X-RateLimit-Limit': '10',
};

async function gaugeValue(gauge: { get: () => Promise<{ values: { value: number }[] }> }) {
  const { values } = await gauge.get();
  return values[0]?.value;
}

async function requestCount(endpoint: string, outcome: string): Promise<number> {
  const metric = await metricsRegistry.getSingleMetric('api_football_requests_total')?.get();
  const sample = metric?.values.find(
    (value) => value.labels.endpoint === endpoint && value.labels.outcome === outcome,
  );
  return sample?.value ?? 0;
}

/** Same swap as in apiFootball.test.ts: fake timers do not drive AbortSignal.timeout. */
function fakeAbortSignalTimeout(): void {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );
    }, ms);
    return controller.signal;
  });
}

describe('API-Football metrics', () => {
  beforeEach(() => {
    metricsRegistry.resetMetrics();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it('reads the daily and per-minute quota headers into gauges', async () => {
    fetchMock.mockResolvedValue(response(200, QUOTA_HEADERS));

    await apiFootball.get('/fixtures', { live: '39-140' });

    expect(await gaugeValue(apiFootballDailyRemaining)).toBe(42);
    expect(await gaugeValue(apiFootballDailyLimit)).toBe(100);
    expect(await gaugeValue(apiFootballMinuteRemaining)).toBe(9);
    expect(await gaugeValue(apiFootballMinuteLimit)).toBe(10);
    await expect(
      metricsRegistry.getSingleMetricAsString('api_football_daily_remaining'),
    ).resolves.toContain('api_football_daily_remaining 42');
  });

  it('reads the quota headers from an error response too', async () => {
    fetchMock.mockResolvedValue(
      response(429, { ...QUOTA_HEADERS, 'x-ratelimit-requests-remaining': '0' }),
    );

    await expect(apiFootball.get('/fixtures')).rejects.toThrow('429');

    expect(await gaugeValue(apiFootballDailyRemaining)).toBe(0);
    expect(await requestCount('/fixtures', '429')).toBe(1);
  });

  it('leaves a gauge unchanged when its header is missing or not a number', async () => {
    fetchMock
      .mockResolvedValueOnce(response(200, QUOTA_HEADERS))
      .mockResolvedValueOnce(
        response(200, {
          'x-ratelimit-requests-remaining': 'abc',
          'x-ratelimit-requests-limit': '',
          'X-RateLimit-Remaining': '-1',
        }),
      );

    await apiFootball.get('/fixtures');
    await apiFootball.get('/fixtures');

    expect(await gaugeValue(apiFootballDailyRemaining)).toBe(42);
    expect(await gaugeValue(apiFootballDailyLimit)).toBe(100);
    expect(await gaugeValue(apiFootballMinuteRemaining)).toBe(9);
    expect(await gaugeValue(apiFootballMinuteLimit)).toBe(10);
  });

  it('counts a retried 503 and the 200 after it as two requests', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fetchMock.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(200));

    const request = apiFootball.get('/leagues', { id: 39 });
    await vi.runAllTimersAsync();
    await request;

    expect(await requestCount('/leagues', '503')).toBe(1);
    expect(await requestCount('/leagues', '200')).toBe(1);
    const duration = await metricsRegistry
      .getSingleMetric('api_football_request_duration_seconds')
      ?.get();
    const count = duration?.values.find(
      (value) =>
        'metricName' in value &&
        value.metricName === 'api_football_request_duration_seconds_count' &&
        value.labels.endpoint === '/leagues',
    );
    expect(count?.value).toBe(2);
  });

  it('counts a timeout as outcome timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fakeAbortSignalTimeout();
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );

    const request = apiFootball.get('/fixtures', undefined, { retries: 0 });
    const assertion = expect(request).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(config.API_FOOTBALL_TIMEOUT_MS);
    await assertion;

    expect(await requestCount('/fixtures', 'timeout')).toBe(1);
  });

  it('counts a network error as outcome network_error', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(apiFootball.get('/teams', { league: 39 })).rejects.toThrow('fetch failed');

    expect(await requestCount('/teams', 'network_error')).toBe(1);
  });

  it('labels the endpoint with its path only, never a query string or id', async () => {
    fetchMock.mockImplementation(async () => response(200));

    await apiFootball.get('/fixtures/events?fixture=1234');
    await apiFootball.get('/players/9876/squads');

    const metric = await metricsRegistry.getSingleMetric('api_football_requests_total')?.get();
    const endpoints = metric?.values.map((value) => value.labels.endpoint);
    expect(endpoints).toEqual(['/fixtures/events', '/players/:id/squads']);
  });
});
