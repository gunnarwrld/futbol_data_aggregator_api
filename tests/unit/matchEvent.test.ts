import { describe, expect, it } from 'vitest';
import { mapEventType, matchEventSourceKey } from '../../src/services/matchEvent.js';

describe('mapEventType', () => {
  it.each([
    ['Goal', 'Normal Goal', 'GOAL'],
    ['Goal', 'Own Goal', 'OWN_GOAL'],
    ['Goal', 'Penalty', 'PENALTY_GOAL'],
    ['Goal', 'Missed Penalty', 'MISSED_PENALTY'],
    ['Goal', 'normal goal', 'GOAL'],
    ['Goal', 'OWN GOAL', 'OWN_GOAL'],
    ['Goal', 'penalty', 'PENALTY_GOAL'],
    ['Goal', 'Missed penalty', 'MISSED_PENALTY'],
    ['Goal', ' Missed Penalty ', 'MISSED_PENALTY'],
    // An unknown goal detail is still a goal; the raw detail is stored next to it.
    ['Goal', 'Header Goal', 'GOAL'],
    ['Card', 'Yellow Card', 'YELLOW_CARD'],
    ['Card', 'Second Yellow card', 'SECOND_YELLOW'],
    ['Card', 'Second Yellow Card', 'SECOND_YELLOW'],
    ['Card', 'second yellow card', 'SECOND_YELLOW'],
    ['Card', 'yellow card', 'YELLOW_CARD'],
    ['Card', 'Red Card', 'RED_CARD'],
    ['Card', 'RED CARD', 'RED_CARD'],
    ['Card', 'Manager card', 'CARD'],
    ['subst', 'Substitution 1', 'SUBSTITUTION'],
    ['Subst', 'Substitution 2', 'SUBSTITUTION'],
    ['Var', 'Goal cancelled', 'VAR'],
    ['Var', 'Penalty confirmed', 'VAR'],
    ['VAR', 'Goal Disallowed - offside', 'VAR'],
    // Unknown types keep the old fallback: the type in upper case.
    ['Offside', 'Offside', 'OFFSIDE'],
  ])('maps %s / %j to %s', (type, detail, expected) => {
    expect(mapEventType(type, detail)).toBe(expected);
  });

  it('never maps a missed penalty to a goal or a second yellow to a yellow card', () => {
    expect(mapEventType('Goal', 'Missed Penalty')).not.toBe('GOAL');
    expect(mapEventType('Card', 'Second Yellow card')).not.toBe('YELLOW_CARD');
  });
});

describe('matchEventSourceKey', () => {
  function event(overrides: {
    elapsed?: number;
    extra?: number | null;
    playerId?: number | null;
    type?: string;
    detail?: string;
    assist?: { id: number | null; name: string | null };
  }) {
    return {
      time: { elapsed: overrides.elapsed ?? 90, extra: overrides.extra ?? null },
      team: { id: 10, name: 'Porto', logo: '' },
      player: { id: overrides.playerId === undefined ? 55 : overrides.playerId, name: 'Pepe' },
      type: overrides.type ?? 'Goal',
      detail: overrides.detail ?? 'Normal Goal',
      comments: null,
      ...(overrides.assist ? { assist: overrides.assist } : {}),
    };
  }

  it('joins team, raw type, elapsed, extra and player ids', () => {
    expect(matchEventSourceKey(event({ extra: 4 }))).toBe('10:Goal:90:4:55');
    expect(matchEventSourceKey(event({ extra: null, playerId: null }))).toBe('10:Goal:90:0:none');
  });

  it('tells stoppage-time events in the same minute apart', () => {
    expect(matchEventSourceKey(event({ extra: 2 }))).not.toBe(
      matchEventSourceKey(event({ extra: 5 })),
    );
  });

  it('ignores the detail and the assist, which upstream fills in or corrects later', () => {
    const first = matchEventSourceKey(event({ detail: 'Normal Goal' }));
    expect(matchEventSourceKey(event({ detail: 'Own Goal' }))).toBe(first);
    expect(
      matchEventSourceKey(event({ detail: 'Normal Goal', assist: { id: 7, name: 'Otávio' } })),
    ).toBe(first);
  });
});
