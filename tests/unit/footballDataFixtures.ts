interface MatchOverrides {
  id?: number;
  competition?: number;
  status?: string;
  utcDate?: string;
  home?: number | null;
  away?: number | null;
  score?: [number | null, number | null];
  penalties?: [number, number];
}

/** A match as football-data.org v4 lists it, cut down to the fields the app reads. */
export function providerMatch(overrides: MatchOverrides): Record<string, unknown> {
  const { home = 57, away = 61, score = [0, 0], penalties } = overrides;

  return {
    id: overrides.id ?? 1,
    utcDate: overrides.utcDate ?? '2026-12-26T15:00:00Z',
    status: overrides.status ?? 'FINISHED',
    competition: { id: overrides.competition ?? 2021, name: 'Premier League', code: 'PL' },
    homeTeam: { id: home, name: home === null ? null : `Team ${home}` },
    awayTeam: { id: away, name: away === null ? null : `Team ${away}` },
    score: {
      winner: null,
      duration: penalties ? 'PENALTY_SHOOTOUT' : 'REGULAR',
      fullTime: { home: score[0], away: score[1] },
      halfTime: { home: null, away: null },
      ...(penalties ? { penalties: { home: penalties[0], away: penalties[1] } } : {}),
    },
  };
}
