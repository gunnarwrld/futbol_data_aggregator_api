import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/database.js';

describe('foreign-key indexes', () => {
  it('creates Match(leagueId, matchDate) and MatchEvent(teamId) after migrate deploy', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string }[]>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN ('Match_leagueId_matchDate_idx', 'MatchEvent_teamId_idx')
      ORDER BY indexname
    `;

    expect(rows.map((row) => row.indexname)).toEqual([
      'MatchEvent_teamId_idx',
      'Match_leagueId_matchDate_idx',
    ]);
  });
});
