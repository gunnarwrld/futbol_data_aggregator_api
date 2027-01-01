import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/config/logger.js';
import {
  footballData,
  FootballDataRequestError,
  FootballDataResponseError,
  isFootballDataRefusal,
} from '../../src/integrations/footballData.js';

const fetchMock = vi.fn();

function respond(body: unknown, status = 200): void {
  fetchMock.mockResolvedValueOnce(
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
  );
}

function requestedUrl(call = 0): string {
  return (fetchMock.mock.calls[call] as [string, RequestInit])[0];
}

const premierLeague = {
  id: 2021,
  name: 'Premier League',
  code: 'PL',
  area: { id: 2072, name: 'England', code: 'ENG' },
  currentSeason: { id: 2502, startDate: '2026-08-21', endDate: '2027-05-30' },
};

describe('footballData client', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it('asks for one competition with the token header and a time limit', async () => {
    respond(premierLeague);

    await expect(footballData.getCompetition(2021)).resolves.toMatchObject({
      id: 2021,
      name: 'Premier League',
      area: { name: 'England' },
      currentSeason: { startDate: '2026-08-21', endDate: '2027-05-30' },
    });

    expect(requestedUrl()).toBe('https://api.football-data.org/v4/competitions/2021');
    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    expect(init.headers).toEqual({ 'X-Auth-Token': 'test_api_key' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('asks for the teams and matches of the current season without naming a season', async () => {
    respond({ teams: [{ id: 57 }] });
    respond({ matches: [{ id: 1 }, { id: 2 }] });

    await expect(footballData.getTeams(2021)).resolves.toEqual([{ id: 57 }]);
    await expect(footballData.getMatches(2021)).resolves.toEqual([{ id: 1 }, { id: 2 }]);

    expect(requestedUrl(0)).toBe('https://api.football-data.org/v4/competitions/2021/teams');
    expect(requestedUrl(1)).toBe('https://api.football-data.org/v4/competitions/2021/matches');
  });

  it('turns a time span into whole UTC days, with the end day excluded by the provider', async () => {
    respond({ matches: [] });

    await footballData.getMatchesBetween(
      new Date('2026-12-29T22:30:00Z'),
      new Date('2026-12-30T01:45:00Z'),
    );

    expect(requestedUrl()).toBe(
      'https://api.football-data.org/v4/matches?dateFrom=2026-12-29&dateTo=2026-12-31',
    );
  });

  it.each([400, 401, 403, 429])('reports HTTP %i as a refusal with its reason', async (status) => {
    respond({ message: 'Your API token is invalid.', errorCode: status }, status);

    const err: unknown = await footballData.getTeams(2021).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FootballDataRequestError);
    expect((err as FootballDataRequestError).status).toBe(status);
    expect((err as Error).message).toBe(
      `football-data.org answered HTTP ${status}: Your API token is invalid.`,
    );
    expect(isFootballDataRefusal(err)).toBe(true);
  });

  it('does not treat HTTP 404 as a refusal', async () => {
    respond('<html>not json</html>', 404);

    const err: unknown = await footballData.getTeams(2021).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(FootballDataRequestError);
    expect((err as Error).message).toBe('football-data.org answered HTTP 404');
    expect(isFootballDataRefusal(err)).toBe(false);
  });

  it.each([500, 503])('does not treat HTTP %i as a refusal', async (status) => {
    vi.useFakeTimers();
    respond('<html>not json</html>', status);
    respond('<html>not json</html>', status);
    respond('<html>not json</html>', status);

    const pending = footballData.getTeams(2021).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err: unknown = await pending;
    vi.useRealTimers();

    expect(err).toBeInstanceOf(FootballDataRequestError);
    expect((err as Error).message).toBe(`football-data.org answered HTTP ${status}`);
    expect(isFootballDataRefusal(err)).toBe(false);
  });

  it('fails on a 200 answer that does not hold the data, instead of returning nothing', async () => {
    respond({ errors: { access: 'Your account is suspended' } });
    respond('not json');

    await expect(footballData.getMatches(2021)).rejects.toBeInstanceOf(FootballDataResponseError);
    await expect(footballData.getMatches(2021)).rejects.toBeInstanceOf(FootballDataResponseError);
  });

  describe('bounded retry', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function settle<T>(promise: Promise<T>): Promise<T> {
      const pending = promise.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await vi.runAllTimersAsync();
      const result = await pending;
      if (!result.ok) throw result.error;
      return result.value;
    }

    it('returns data after two 503 answers and a 200', async () => {
      respond({ message: 'unavailable' }, 503);
      respond({ message: 'unavailable' }, 503);
      respond({ teams: [{ id: 57 }] });

      await expect(settle(footballData.getTeams(2021))).resolves.toEqual([{ id: 57 }]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('throws after three 503 answers', async () => {
      respond({ message: 'unavailable' }, 503);
      respond({ message: 'unavailable' }, 503);
      respond({ message: 'unavailable' }, 503);

      const err: unknown = await settle(footballData.getTeams(2021)).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(FootballDataRequestError);
      expect((err as FootballDataRequestError).status).toBe(503);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it.each([500, 502, 504])('retries HTTP %i', async (status) => {
      respond('<html>bad gateway</html>', status);
      respond({ teams: [] });

      await expect(settle(footballData.getTeams(2021))).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([400, 401, 403, 404, 429])('never retries HTTP %i', async (status) => {
      respond({ message: 'no' }, status);

      const err: unknown = await settle(footballData.getTeams(2021)).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(FootballDataRequestError);
      expect((err as FootballDataRequestError).status).toBe(status);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('retries a timeout and then returns data', async () => {
      const timeout = new Error('The operation was aborted due to timeout');
      timeout.name = 'TimeoutError';
      fetchMock.mockRejectedValueOnce(timeout);
      respond({ teams: [{ id: 57 }] });

      await expect(settle(footballData.getTeams(2021))).resolves.toEqual([{ id: 57 }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('retries when the time runs out while the body is still arriving', async () => {
      const timeout = new Error('The operation was aborted due to timeout');
      timeout.name = 'TimeoutError';
      const stalled = new Response('{}', { status: 200 });
      vi.spyOn(stalled, 'json').mockRejectedValue(timeout);
      fetchMock.mockResolvedValueOnce(stalled);
      respond({ teams: [{ id: 57 }] });

      await expect(settle(footballData.getTeams(2021))).resolves.toEqual([{ id: 57 }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('waits for Retry-After but not longer than the cap', async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'unavailable' }), {
          status: 503,
          headers: { 'Retry-After': '120' },
        }),
      );
      respond({ teams: [] });

      const pending = footballData.getTeams(2021);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it('never puts the token in an error or a log line', async () => {
    const errorSpy = vi.mocked(logger.error);
    respond({ message: 'Your API token is invalid.' }, 400);

    const err: unknown = await footballData.getTeams(2021).catch((e: unknown) => e);

    expect(JSON.stringify([err, String(err), errorSpy.mock.calls])).not.toContain('test_api_key');
    expect(errorSpy).toHaveBeenCalledWith(
      { path: '/competitions/2021/teams', status: 400, reason: 'Your API token is invalid.' },
      'football-data.org request failed',
    );
  });
});
