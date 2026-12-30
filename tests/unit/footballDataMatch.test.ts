import { describe, expect, it } from 'vitest';
import { parseProviderMatch } from '../../src/integrations/footballDataMatch.js';
import { providerMatch } from './footballDataFixtures.js';

describe('parseProviderMatch', () => {
  it('keeps the ids, the kickoff and the full-time score', () => {
    expect(parseProviderMatch(providerMatch({ id: 1, home: 57, away: 61, score: [2, 1] }))).toEqual(
      {
        externalId: 1,
        competitionId: 2021,
        matchDate: new Date('2026-12-26T15:00:00Z'),
        status: 'FINISHED',
        homeTeamId: 57,
        awayTeamId: 61,
        homeScore: 2,
        awayScore: 1,
      },
    );
  });

  it.each([
    ['SCHEDULED', 'SCHEDULED'],
    ['TIMED', 'SCHEDULED'],
    ['POSTPONED', 'SCHEDULED'],
    ['IN_PLAY', 'LIVE'],
    ['PAUSED', 'LIVE'],
    ['EXTRA_TIME', 'LIVE'],
    ['PENALTY_SHOOTOUT', 'LIVE'],
    ['SUSPENDED', 'LIVE'],
    ['FINISHED', 'FINISHED'],
    ['AWARDED', 'FINISHED'],
    ['CANCELLED', 'FINISHED'],
    ['SOMETHING_NEW', 'SCHEDULED'],
  ])('maps status %s to %s', (provider, stored) => {
    expect(parseProviderMatch(providerMatch({ status: provider }))?.status).toBe(stored);
  });

  it('stores a match without a score yet as 0-0', () => {
    const match = parseProviderMatch(providerMatch({ status: 'TIMED', score: [null, null] }));

    expect(match).toMatchObject({ homeScore: 0, awayScore: 0 });
  });

  it('leaves the shoot-out goals out of the score', () => {
    // football-data.org adds them to fullTime: 1-1 and 6-5 on penalties arrives as 7-6.
    const match = parseProviderMatch(providerMatch({ score: [7, 6], penalties: [6, 5] }));

    expect(match).toMatchObject({ homeScore: 1, awayScore: 1 });
  });

  it('accepts a knockout match whose teams are not known yet', () => {
    const match = parseProviderMatch(providerMatch({ status: 'TIMED', home: null, away: null }));

    expect(match).toMatchObject({ homeTeamId: null, awayTeamId: null });
  });

  it.each([
    ['null', null],
    ['no id', { ...providerMatch({}), id: undefined }],
    ['an id beyond the integer column', providerMatch({ id: 2_147_483_648 })],
    ['a fractional team id', providerMatch({ home: 1.5 })],
    ['no away team', { ...providerMatch({}), awayTeam: undefined }],
    ['a bad date', { ...providerMatch({}), utcDate: 'soon' }],
    ['no score', { ...providerMatch({}), score: undefined }],
  ])('returns null for a match with %s', (_reason, raw) => {
    expect(parseProviderMatch(raw)).toBeNull();
  });
});
