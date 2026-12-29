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

  it.each([404, 500, 503])('does not treat HTTP %i as a refusal', async (status) => {
    respond('<html>not json</html>', status);

    const err: unknown = await footballData.getTeams(2021).catch((e: unknown) => e);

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
