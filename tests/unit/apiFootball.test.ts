import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config/index.js';
import { logger } from '../../src/config/logger.js';
import {
  apiFootball,
  ApiFootballRequestError,
  ApiFootballTimeoutError,
} from '../../src/integrations/apiFootball.js';
import {
  apiFootballFixtureEventSchema,
  apiFootballFixtureSchema,
  apiFootballLeagueSchema,
  apiFootballTeamSchema,
} from '../../src/integrations/apiFootball.schemas.js';

const fetchMock = vi.fn();

function jsonResponse(
  body: unknown,
  init?: { ok?: boolean; status?: number; statusText?: string },
): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    statusText: init?.statusText ?? 'OK',
    headers: new Headers(),
    json: async () => body,
  } as Response;
}

describe('apiFootball', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it('sends the API key and query string', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      jsonResponse({
        get: 'leagues',
        parameters: {},
        errors: [],
        results: 0,
        paging: { current: 1, total: 1 },
        response: [],
      }),
    );

    await apiFootball.get('/leagues', { country: 'Portugal', season: 2025 });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://v3.football.api-sports.io/leagues?country=Portugal&season=2025');
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual(expect.objectContaining({ 'x-apisports-key': 'test_api_key' }));
  });

  it('returns the payload when errors is empty', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const payload = {
      get: 'status',
      parameters: {},
      errors: {},
      results: 1,
      paging: { current: 1, total: 1 },
      response: [{ account: 'ok' }],
    };
    fetchMock.mockResolvedValue(jsonResponse(payload));

    await expect(apiFootball.get('/status')).resolves.toEqual({ ...payload, dropped: 0 });
    await expect(apiFootball.getStatus()).resolves.toEqual(payload);
  });

  it('throws on an HTTP failure before reading a body', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      jsonResponse(null, { ok: false, status: 429, statusText: 'Too Many Requests' }),
    );

    await expect(apiFootball.get('/fixtures')).rejects.toThrow(
      'API-Football request failed: 429 Too Many Requests',
    );
  });

  it('logs the upstream body of an HTTP failure', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const body = JSON.stringify({ errors: { token: 'Missing application key' } });
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      headers: new Headers(),
      text: async () => body,
    });

    await expect(apiFootball.get('/fixtures')).rejects.toThrow(
      'API-Football request failed: 403 Forbidden',
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: '/fixtures', status: 403, upstreamBody: body }),
      'API-Football request failed',
    );
  });

  it('throws when the payload lists API errors as an array or an object', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const base = {
      get: 'leagues',
      parameters: {},
      results: 0,
      paging: { current: 1, total: 1 },
      response: [],
    };
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ ...base, errors: ['plan'] }))
      .mockResolvedValueOnce(
        jsonResponse({ ...base, errors: { token: 'Missing application key' } }),
      );

    await expect(apiFootball.get('/leagues')).rejects.toThrow('API-Football errors');
    await expect(apiFootball.get('/leagues')).rejects.toThrow('Missing application key');
  });
});

const handWrittenFixtures = JSON.parse(
  readFileSync(
    new URL('../fixtures/apiFootball/fixtures-league-39-season-2024.json', import.meta.url),
    'utf8',
  ),
) as { response: Record<string, unknown>[] } & Record<string, unknown>;

function envelope(response: unknown[], get = 'fixtures'): Record<string, unknown> {
  return {
    get,
    parameters: {},
    errors: [],
    results: response.length,
    paging: { current: 1, total: 1 },
    response,
  };
}

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function statusResponse(status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify({ message: `upstream ${String(status)}` }), {
    status,
    headers,
  });
}

/**
 * Node's AbortSignal.timeout runs on an internal timer that fake timers do not
 * control. Swap it for an equivalent signal driven by the faked setTimeout.
 */
function fakeAbortSignalTimeout(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );
    }, ms);
    return controller.signal;
  });
}

/** A fetch that never answers and only rejects when its signal aborts. */
function hangingFetch(_url: string, init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => {
      reject(init.signal?.reason as Error);
    });
  });
}

describe('apiFootball resilience', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubGlobal('fetch', fetchMock);
    // Jitter is ±25% around the base delay; 0.5 lands exactly on it.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    fakeAbortSignalTimeout();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  describe('timeout', () => {
    it('passes API_FOOTBALL_TIMEOUT_MS to the request signal', async () => {
      fetchMock.mockResolvedValue(okResponse(envelope([])));

      await apiFootball.get('/fixtures');

      expect(AbortSignal.timeout).toHaveBeenCalledWith(config.API_FOOTBALL_TIMEOUT_MS);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it('rejects with ApiFootballTimeoutError when upstream never answers', async () => {
      fetchMock.mockImplementation(hangingFetch);

      const request = apiFootball.get('/fixtures', { live: 'all' }, { retries: 0 });
      const assertion = expect(request).rejects.toBeInstanceOf(ApiFootballTimeoutError);
      await vi.advanceTimersByTimeAsync(config.API_FOOTBALL_TIMEOUT_MS);
      await assertion;

      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('retries a timeout and throws ApiFootballTimeoutError after the last attempt', async () => {
      fetchMock.mockImplementation(hangingFetch);

      const request = apiFootball.get('/fixtures');
      const assertion = expect(request).rejects.toMatchObject({
        name: 'ApiFootballTimeoutError',
        timeoutMs: config.API_FOOTBALL_TIMEOUT_MS,
      });
      await vi.runAllTimersAsync();
      await assertion;

      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('returns data when a retry after a timeout succeeds', async () => {
      fetchMock
        .mockImplementationOnce(hangingFetch)
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.runAllTimersAsync();

      await expect(request).resolves.toMatchObject({ results: 0, response: [] });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('maps a timeout while reading the body to ApiFootballTimeoutError', async () => {
      fetchMock.mockImplementation((_url: string, init: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          json: () => hangingFetch('', init),
        } as unknown as Response),
      );

      const request = apiFootball.get('/fixtures', undefined, { retries: 0 });
      const assertion = expect(request).rejects.toBeInstanceOf(ApiFootballTimeoutError);
      await vi.advanceTimersByTimeAsync(config.API_FOOTBALL_TIMEOUT_MS);
      await assertion;
    });

    it('does not retry a network error that is not a timeout', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'));

      await expect(apiFootball.get('/fixtures')).rejects.toThrow('fetch failed');
      expect(fetchMock).toHaveBeenCalledOnce();
    });
  });

  describe('retry', () => {
    it('returns data after 503, 503, 200 and logs each retry', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      fetchMock
        .mockResolvedValueOnce(statusResponse(503))
        .mockResolvedValueOnce(statusResponse(503))
        .mockResolvedValueOnce(okResponse(envelope([], 'leagues')));

      const request = apiFootball.get('/leagues', { id: 39 });
      await vi.runAllTimersAsync();

      await expect(request).resolves.toMatchObject({ get: 'leagues', response: [] });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ endpoint: '/leagues', attempt: 1, status: 503, delayMs: 1_000 }),
        'Retrying API-Football request',
      );
      expect(warnSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ endpoint: '/leagues', attempt: 2, status: 503, delayMs: 3_000 }),
        'Retrying API-Football request',
      );
    });

    it('waits about 1 s and then about 3 s between attempts', async () => {
      fetchMock.mockResolvedValue(statusResponse(503));

      const request = apiFootball.get('/fixtures');
      const assertion = expect(request).rejects.toBeInstanceOf(ApiFootballRequestError);

      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await assertion;
    });

    it('adds jitter to the backoff', async () => {
      vi.mocked(Math.random).mockReturnValue(0);
      fetchMock
        .mockResolvedValueOnce(statusResponse(503))
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.advanceTimersByTimeAsync(749);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(request).resolves.toMatchObject({ response: [] });
    });

    it('throws ApiFootballRequestError after 503 three times', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      fetchMock.mockResolvedValue(statusResponse(503));

      const request = apiFootball.get('/fixtures');
      const assertion = expect(request).rejects.toMatchObject({
        name: 'ApiFootballRequestError',
        status: 503,
      });
      await vi.runAllTimersAsync();
      await assertion;

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: '/fixtures', status: 503, attempt: 3 }),
        'API-Football request failed',
      );
    });

    it.each([500, 502, 504])('retries HTTP %i', async (status) => {
      fetchMock
        .mockResolvedValueOnce(statusResponse(status))
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.runAllTimersAsync();

      await expect(request).resolves.toMatchObject({ response: [] });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([400, 401, 403, 404, 429])('never retries HTTP %i', async (status) => {
      fetchMock.mockResolvedValue(statusResponse(status, { 'Retry-After': '1' }));

      const request = apiFootball.get('/fixtures');
      const assertion = expect(request).rejects.toMatchObject({ status });
      await vi.runAllTimersAsync();
      await assertion;

      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('makes one call with retries: 0', async () => {
      fetchMock.mockResolvedValue(statusResponse(503));

      await expect(apiFootball.get('/fixtures', undefined, { retries: 0 })).rejects.toMatchObject({
        status: 503,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, 6])(
      'rejects retries: %s before any request',
      async (retries) => {
        await expect(apiFootball.get('/fixtures', undefined, { retries })).rejects.toThrow(
          RangeError,
        );
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it('makes retries + 1 calls for a custom retry count', async () => {
      fetchMock.mockResolvedValue(statusResponse(502));

      const request = apiFootball.get('/fixtures', undefined, { retries: 1 });
      const assertion = expect(request).rejects.toMatchObject({ status: 502 });
      await vi.runAllTimersAsync();
      await assertion;

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('honours Retry-After in seconds', async () => {
      fetchMock
        .mockResolvedValueOnce(statusResponse(503, { 'Retry-After': '5' }))
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(request).resolves.toMatchObject({ response: [] });
    });

    it('honours Retry-After as an IMF-fixdate', async () => {
      vi.setSystemTime(new Date('2026-05-01T12:00:00Z'));
      fetchMock
        .mockResolvedValueOnce(
          statusResponse(503, { 'Retry-After': 'Fri, 01 May 2026 12:00:04 GMT' }),
        )
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.advanceTimersByTimeAsync(3_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(request).resolves.toMatchObject({ response: [] });
    });

    it('retries at once when the Retry-After date is in the past', async () => {
      vi.setSystemTime(new Date('2026-05-01T12:00:00Z'));
      fetchMock
        .mockResolvedValueOnce(
          statusResponse(503, { 'Retry-After': new Date('2026-05-01T11:00:00Z').toUTCString() }),
        )
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(request).resolves.toMatchObject({ response: [] });
    });

    it('caps a Retry-After HTTP date at 10 s', async () => {
      vi.setSystemTime(new Date('2026-12-17T10:00:00Z'));
      fetchMock
        .mockResolvedValueOnce(
          statusResponse(503, { 'Retry-After': 'Thu, 17 Dec 2026 11:00:00 GMT' }),
        )
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.advanceTimersByTimeAsync(9_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(request).resolves.toMatchObject({ response: [] });
    });

    it('caps Retry-After at 10 s', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      fetchMock
        .mockResolvedValueOnce(statusResponse(503, { 'Retry-After': '120' }))
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.advanceTimersByTimeAsync(9_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(request).resolves.toMatchObject({ response: [] });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: 503, delayMs: 10_000 }),
        'Retrying API-Football request',
      );
    });

    it.each([
      'soon',
      '-1',
      '1.5',
      'Foo, 99 Bar 2015 07:28:00 GMT',
      // Invalid weekday token, then a real token that does not match the date.
      'Foo, 17 Dec 2026 10:00:08 GMT',
      'Mon, 17 Dec 2026 10:00:08 GMT',
      // Impossible day and time.
      'Mon, 30 Feb 2026 10:00:08 GMT',
      'Thu, 17 Dec 2026 25:00:08 GMT',
      'Thu, 17 Dec 2026 10:00:08 UTC',
      // Obsolete RFC 850 and asctime forms (RFC 9110 section 5.6.7).
      'Thursday, 17-Dec-26 10:00:08 GMT',
      'Thu Dec 17 10:00:08 2026',
    ])('falls back to the backoff when Retry-After is %s', async (retryAfter) => {
      fetchMock
        .mockResolvedValueOnce(statusResponse(503, { 'Retry-After': retryAfter }))
        .mockResolvedValueOnce(okResponse(envelope([])));

      const request = apiFootball.get('/fixtures');
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(request).resolves.toMatchObject({ response: [] });
    });
  });
});

describe('apiFootball schema validation', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it('accepts the hand-written fixtures response, keeping unknown fields', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(okResponse(handWrittenFixtures));

    const data = await apiFootball.get(
      '/fixtures',
      { league: 39, season: 2024 },
      {
        schema: apiFootballFixtureSchema,
      },
    );

    expect(data.response).toHaveLength(3);
    expect(data.dropped).toBe(0);
    expect(data.response.map((item) => item.fixture.status.short)).toEqual(['FT', '1H', 'NS']);
    expect(data.response[0]).toHaveProperty('score.fulltime.home', 1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each<[string, (fixture: Record<string, any>) => void]>([
    ['a fractional fixture id', (f) => (f.fixture.id = 1208022.5)],
    ['an id above the int4 range', (f) => (f.teams.home.id = 2_147_483_648)],
    ['a zero team id', (f) => (f.teams.away.id = 0)],
    ['a negative score', (f) => (f.goals.home = -1)],
    ['a fractional score', (f) => (f.goals.away = 0.5)],
    ['a negative shoot-out score', (f) => (f.score = { penalty: { home: -1, away: 0 } })],
    ['a fractional shoot-out score', (f) => (f.score = { penalty: { home: 4, away: 2.5 } })],
    [
      'a shoot-out score above the int4 range',
      (f) => (f.score = { penalty: { home: 2_147_483_648, away: 0 } }),
    ],
    ['an impossible date', (f) => (f.fixture.date = '2024-02-30T15:00:00+00:00')],
    ['a date without an offset', (f) => (f.fixture.date = '2024-08-17T11:30:00')],
  ])('drops only the fixture with %s', async (_case, corrupt) => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const [first, second] = structuredClone(handWrittenFixtures.response) as [
      Record<string, any>,
      Record<string, any>,
    ];
    corrupt(second);
    fetchMock.mockResolvedValue(okResponse(envelope([first, second])));

    const data = await apiFootball.get('/fixtures', undefined, {
      schema: apiFootballFixtureSchema,
    });

    expect(data.response.map((item) => item.fixture.id)).toEqual([1208021]);
    expect(data.dropped).toBe(1);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it('rejects a fractional or negative event minute', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const event = {
      time: { elapsed: 23, extra: null },
      team: { id: 33, name: 'Manchester United', logo: '' },
      player: { id: 55, name: 'Player' },
      type: 'Goal',
      detail: 'Normal Goal',
      comments: null,
    };
    fetchMock.mockResolvedValue(
      okResponse(
        envelope([
          event,
          { ...event, time: { elapsed: 23.5, extra: null } },
          { ...event, time: { elapsed: 90, extra: -2 } },
          { ...event, player: { id: 1.5, name: 'Player' } },
        ]),
      ),
    );

    const data = await apiFootball.get('/fixtures/events', undefined, {
      schema: apiFootballFixtureEventSchema,
    });

    expect(data.response).toEqual([event]);
    expect(data.dropped).toBe(3);
  });

  it('accepts fixture.status.elapsed: null', async () => {
    fetchMock.mockResolvedValue(okResponse(handWrittenFixtures));

    const data = await apiFootball.get('/fixtures', undefined, {
      schema: apiFootballFixtureSchema,
    });

    const notStarted = data.response.find((item) => item.fixture.status.short === 'NS');
    expect(notStarted?.fixture.status.elapsed).toBeNull();
    expect(notStarted?.goals).toEqual({ home: null, away: null });
  });

  it('drops one malformed fixture, returns the valid ones and warns once', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const [first, second, third] = handWrittenFixtures.response as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    const malformed = {
      ...second,
      teams: { home: { id: '57', name: 'Ipswich', logo: '', winner: null }, away: null },
    };
    fetchMock.mockResolvedValue(okResponse(envelope([first, malformed, third])));

    const data = await apiFootball.get('/fixtures', undefined, {
      schema: apiFootballFixtureSchema,
    });

    expect(data.response.map((item) => item.fixture.id)).toEqual([1208021, 1208023]);
    expect(warnSpy).toHaveBeenCalledOnce();
    const [logged, message] = warnSpy.mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toBe('Dropping invalid API-Football item');
    expect(logged).toMatchObject({ endpoint: '/fixtures', index: 1 });
    expect(logged.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'teams.home.id' }),
        expect.objectContaining({ path: 'teams.away' }),
      ]),
    );
    // Issues describe the problem without echoing the upstream payload.
    expect(JSON.stringify(logged)).not.toContain('Ipswich');
  });

  it('validates league, team and fixture event items', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const league = {
      league: { id: 39, name: 'Premier League', type: 'League', logo: '' },
      country: { name: 'England', code: 'GB-ENG', flag: null },
      seasons: [{ year: 2024, start: '2024-08-16', end: '2025-05-25', current: true }],
    };
    const team = {
      team: {
        id: 33,
        name: 'Manchester United',
        code: 'MUN',
        country: 'England',
        founded: 1878,
        national: false,
        logo: '',
      },
      venue: {
        id: null,
        name: null,
        address: null,
        city: null,
        capacity: null,
        surface: null,
        image: null,
      },
    };
    const event = {
      time: { elapsed: 23, extra: null },
      team: { id: 33, name: 'Manchester United', logo: '' },
      player: { id: null, name: null },
      assist: { id: null, name: null },
      type: 'Goal',
      detail: 'Normal Goal',
      comments: null,
    };
    fetchMock
      .mockResolvedValueOnce(okResponse(envelope([league, { ...league, seasons: null }])))
      .mockResolvedValueOnce(okResponse(envelope([team, { ...team, venue: undefined }])))
      .mockResolvedValueOnce(okResponse(envelope([event, { ...event, time: { elapsed: null } }])));

    const leagues = await apiFootball.get('/leagues', undefined, {
      schema: apiFootballLeagueSchema,
    });
    const teams = await apiFootball.get('/teams', undefined, { schema: apiFootballTeamSchema });
    const events = await apiFootball.get('/fixtures/events', undefined, {
      schema: apiFootballFixtureEventSchema,
    });

    expect(leagues.response).toEqual([league]);
    expect(teams.response).toEqual([team]);
    expect(events.response).toEqual([event]);
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it('returns items unchanged when no schema is given', async () => {
    fetchMock.mockResolvedValue(okResponse(envelope([{ anything: true }])));

    const data = await apiFootball.get('/fixtures');

    expect(data.response).toEqual([{ anything: true }]);
  });

  it.each([
    ['response is not an array', { ...envelope([]), response: { fixture: 1 } }],
    ['results is missing', { errors: [], response: [] }],
    ['errors has the wrong type', { ...envelope([]), errors: 'none' }],
    ['get is missing', { ...envelope([]), get: undefined }],
    ['parameters is missing', { ...envelope([]), parameters: undefined }],
    ['paging is missing', { ...envelope([]), paging: undefined }],
    ['the body is not an object', ['not', 'an', 'envelope']],
  ])('throws without retrying when %s', async (_case, body) => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(okResponse(body));

    await expect(
      apiFootball.get('/fixtures', undefined, { schema: apiFootballFixtureSchema }),
    ).rejects.toThrow('API-Football returned an invalid response envelope');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('throws when the body is not JSON', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 200 }));

    await expect(apiFootball.get('/fixtures')).rejects.toThrow(
      'API-Football returned a non-JSON body',
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('returns the /status payload without envelope validation', async () => {
    const payload = {
      get: 'status',
      parameters: [],
      errors: [],
      results: 1,
      paging: { current: 1, total: 1 },
      response: { account: { firstname: 'Test' }, requests: { current: 3, limit_day: 100 } },
    };
    fetchMock.mockResolvedValue(okResponse(payload));

    await expect(apiFootball.getStatus()).resolves.toEqual(payload);
  });
});
