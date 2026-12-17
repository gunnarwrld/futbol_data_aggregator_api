import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/config/database.js';
import { apiFootball } from '../../src/integrations/apiFootball.js';
import { livePollGate } from '../../src/services/livePollGate.js';
import { syncLiveMatchesService } from '../../src/services/syncLiveMatches.service.js';
import { createLeague, createTeam } from './fixtures.js';

const emit = vi.fn();

vi.mock('../../src/integrations/apiFootball.js', () => ({
  apiFootball: { get: vi.fn() },
  isApiFootballAuthOrQuotaError: () => false,
}));

vi.mock('../../src/config/socket.js', () => ({
  getSocketIO: () => ({ to: () => ({ emit }) }),
}));

function event(type: string, detail: string, elapsed: number, extra: number | null) {
  return {
    time: { elapsed, extra },
    team: { id: 10, name: 'Porto', logo: '' },
    player: { id: 55, name: 'Pepe' },
    type,
    detail,
    comments: null,
  };
}

const payload = [
  event('Goal', 'Normal Goal', 90, 2),
  event('Goal', 'Normal Goal', 90, 5),
  event('Goal', 'Missed Penalty', 30, null),
  event('Card', 'Second Yellow card', 70, null),
  event('subst', 'Substitution 1', 60, null),
];

async function seedLiveMatch(): Promise<{ id: string; teamId: string }> {
  // SYNC_LEAGUE_IDS defaults to 39,140,2 in tests.
  const league = await createLeague({ externalId: 39 });
  const home = await createTeam({ name: 'FC Porto', shortName: 'POR', externalId: 10 });
  const away = await createTeam({ name: 'SL Benfica', shortName: 'BEN', externalId: 20 });
  const match = await prisma.match.create({
    data: {
      externalId: 7001,
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
      status: 'LIVE',
      matchDate: new Date(),
      homeScore: 2,
      awayScore: 0,
    },
  });
  return { id: match.id, teamId: home.id };
}

describe('match event identity', () => {
  beforeEach(() => {
    livePollGate.clear();
    emit.mockClear();
    vi.mocked(apiFootball.get).mockImplementation((async (endpoint: string) => {
      if (endpoint === '/fixtures') {
        return {
          response: [
            {
              fixture: {
                id: 7001,
                referee: null,
                timezone: 'UTC',
                date: new Date().toISOString(),
                timestamp: 1,
                status: { long: 'Second Half', short: '2H', elapsed: 90 },
              },
              league: {
                id: 39,
                name: 'Liga',
                country: 'Portugal',
                logo: '',
                flag: null,
                season: 2025,
                round: '1',
              },
              teams: {
                home: { id: 10, name: 'Porto', logo: '', winner: null },
                away: { id: 20, name: 'Benfica', logo: '', winner: null },
              },
              goals: { home: 2, away: 0 },
            },
          ],
        };
      }
      return { response: payload };
    }) as never);
  });

  it('rejects a second row with the same (matchId, sourceKey)', async () => {
    const match = await seedLiveMatch();
    const data = {
      matchId: match.id,
      teamId: match.teamId,
      eventType: 'GOAL',
      minute: 90,
      extraMinute: 4,
      sourceKey: '10:Goal:90:4:55',
    };
    await prisma.matchEvent.create({ data });

    await expect(prisma.matchEvent.create({ data })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('stores each event once when two syncs run at the same time', async () => {
    const match = await seedLiveMatch();

    const results = await Promise.all([
      syncLiveMatchesService.syncLive(),
      syncLiveMatchesService.syncLive(),
    ]);

    const rows = await prisma.matchEvent.findMany({
      where: { matchId: match.id },
      orderBy: [{ minute: 'asc' }, { extraMinute: 'asc' }],
    });
    expect(rows).toHaveLength(payload.length);
    expect(rows.map((row) => [row.eventType, row.minute, row.extraMinute])).toEqual([
      ['MISSED_PENALTY', 30, null],
      ['SUBSTITUTION', 60, null],
      ['SECOND_YELLOW', 70, null],
      ['GOAL', 90, 2],
      ['GOAL', 90, 5],
    ]);
    // Exactly one of the two syncs created (and broadcast) each event.
    expect(results.reduce((sum, result) => sum + result.events, 0)).toBe(payload.length);
    expect(results.every((result) => result.errors === 0)).toBe(true);
    const newEvents = emit.mock.calls.filter((call: unknown[]) => call[0] === 'match:event');
    expect(newEvents).toHaveLength(payload.length * 2); // match room + live room

    emit.mockClear();
    const again = await syncLiveMatchesService.syncLive();
    expect(again.events).toBe(0);
    expect(await prisma.matchEvent.count({ where: { matchId: match.id } })).toBe(payload.length);
    expect(emit).not.toHaveBeenCalledWith('match:event', expect.anything());
  });

  it('updates a corrected detail in place', async () => {
    const match = await seedLiveMatch();
    await syncLiveMatchesService.syncLive();
    emit.mockClear();

    payload[0] = event('Goal', 'Own Goal', 90, 2);
    try {
      await syncLiveMatchesService.syncLive();
    } finally {
      payload[0] = event('Goal', 'Normal Goal', 90, 2);
    }

    const rows = await prisma.matchEvent.findMany({
      where: { matchId: match.id, minute: 90, extraMinute: 2 },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventType: 'OWN_GOAL', detail: 'Own Goal' });
    expect(emit).toHaveBeenCalledWith(
      'match:event:updated',
      expect.objectContaining({ id: rows[0]?.id, eventType: 'OWN_GOAL' }),
    );
    expect(emit).not.toHaveBeenCalledWith('match:event', expect.anything());
  });
});
