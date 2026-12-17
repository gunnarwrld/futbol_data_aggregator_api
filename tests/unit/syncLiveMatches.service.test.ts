import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/config/database.js';
import { logger } from '../../src/config/logger.js';
import { getSocketIO } from '../../src/config/socket.js';
import { apiFootball } from '../../src/integrations/apiFootball.js';
import {
  apiFootballFixtureEventSchema,
  apiFootballFixtureSchema,
} from '../../src/integrations/apiFootball.schemas.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { LIVE_KICKOFF_LOOKBACK_MS, livePollGate } from '../../src/services/livePollGate.js';
import { syncLiveMatchesService } from '../../src/services/syncLiveMatches.service.js';

const emit = vi.fn();
const to = vi.fn(() => ({ emit }));

vi.mock('../../src/config/database.js', () => ({
  prisma: {
    league: { findMany: vi.fn() },
    match: {
      findUnique: vi.fn(),
      update: vi.fn(),
      findFirst: vi.fn(),
      updateMany: vi.fn(),
    },
    team: { findUnique: vi.fn() },
    player: { findUnique: vi.fn() },
    matchEvent: { createManyAndReturn: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
  },
  disconnectDatabase: vi.fn(),
}));

vi.mock('../../src/integrations/apiFootball.js', () => ({
  apiFootball: { get: vi.fn() },
  isApiFootballAuthOrQuotaError: () => false,
}));

vi.mock('../../src/middleware/cache.js', () => ({
  invalidateCache: vi.fn(),
  cacheMiddleware: vi.fn(),
}));

vi.mock('../../src/config/socket.js', () => ({
  getSocketIO: vi.fn(() => ({ to })),
}));

function liveFixture(id: number, home: number | null, away: number | null, short = '1H') {
  return {
    fixture: {
      id,
      referee: null,
      timezone: 'UTC',
      date: '2026-05-01T15:00:00+00:00',
      timestamp: 1,
      status: { long: short, short, elapsed: 30 },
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
    goals: { home, away },
  };
}

function event(
  type: string,
  detail: string,
  minute: number,
  playerId: number | null,
  extra: number | null = null,
) {
  return {
    time: { elapsed: minute, extra },
    team: { id: 10, name: 'Porto', logo: '' },
    player: { id: playerId, name: playerId ? 'Pepe' : null },
    type,
    detail,
    comments: null,
  };
}

interface StoredEvent {
  id: string;
  matchId: string;
  teamId: string;
  playerId: string | null;
  eventType: string;
  minute: number;
  extraMinute: number | null;
  detail: string | null;
  playerName: string | null;
  sourceKey: string;
  createdAt: Date;
}

type MutableFields = Pick<StoredEvent, 'playerId' | 'eventType' | 'detail' | 'playerName'>;

// In-memory MatchEvent table with the (matchId, sourceKey) unique constraint,
// so the tests check what ends up stored and emitted, not the call shapes.
function useEventStore(): StoredEvent[] {
  const rows: StoredEvent[] = [];
  const visible = ({ sourceKey: _sourceKey, ...row }: StoredEvent) => row;

  vi.mocked(prisma.matchEvent.createManyAndReturn).mockImplementation((async (args: {
    data: Omit<StoredEvent, 'id' | 'createdAt'>[];
    skipDuplicates?: boolean;
  }) => {
    const created: ReturnType<typeof visible>[] = [];
    for (const data of args.data) {
      const taken = rows.some(
        (row) => row.matchId === data.matchId && row.sourceKey === data.sourceKey,
      );
      if (taken) {
        if (args.skipDuplicates) continue;
        throw new Error('Unique constraint failed on the fields: (`matchId`,`sourceKey`)');
      }
      const row = { id: `event-${rows.length + 1}`, createdAt: new Date(0), ...data };
      rows.push(row);
      created.push(visible(row));
    }
    return created;
  }) as never);

  vi.mocked(prisma.matchEvent.findUnique).mockImplementation((async (args: {
    where: { matchId_sourceKey: { matchId: string; sourceKey: string } };
  }) => {
    const { matchId, sourceKey } = args.where.matchId_sourceKey;
    const row = rows.find((item) => item.matchId === matchId && item.sourceKey === sourceKey);
    return row ? visible(row) : null;
  }) as never);

  vi.mocked(prisma.matchEvent.updateMany).mockImplementation((async (args: {
    where: { id: string } & MutableFields;
    data: MutableFields;
  }) => {
    const { id, ...expected } = args.where;
    const hit = rows.filter(
      (row) =>
        row.id === id &&
        (Object.keys(expected) as (keyof MutableFields)[]).every(
          (key) => row[key] === expected[key],
        ),
    );
    for (const row of hit) Object.assign(row, args.data);
    return { count: hit.length };
  }) as never);

  return rows;
}

describe('syncLiveMatchesService', () => {
  let storedEvents: StoredEvent[];

  beforeEach(() => {
    livePollGate.clear();
    vi.clearAllMocks();
    vi.mocked(prisma.league.findMany).mockResolvedValue([{ id: 'league-1' }] as never);
    vi.mocked(prisma.match.findFirst).mockResolvedValue({ id: 'candidate' } as never);
    vi.mocked(prisma.match.updateMany).mockResolvedValue({ count: 0 });
    to.mockReturnValue({ emit });
    vi.mocked(getSocketIO).mockReturnValue({ to } as never);
    vi.mocked(invalidateCache).mockResolvedValue();
    vi.mocked(prisma.match.update).mockImplementation(async (args) => {
      const data = (
        args as { where: { id: string }; data: { homeScore: number; awayScore: number } }
      ).data;
      return { id: 'match-1', ...data, status: 'LIVE' } as Awaited<
        ReturnType<typeof prisma.match.update>
      >;
    });
    vi.mocked(prisma.team.findUnique).mockResolvedValue({ id: 'team-10' } as never);
    vi.mocked(prisma.player.findUnique).mockResolvedValue({ id: 'player-55' } as never);
    storedEvents = useEventStore();
  });

  it('returns immediately when nothing is live and does not touch the cache', async () => {
    vi.mocked(apiFootball.get).mockResolvedValue({ response: [] } as Awaited<
      ReturnType<typeof apiFootball.get>
    >);

    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
      updated: 0,
      events: 0,
      errors: 0,
      skipped: false,
    });
    expect(invalidateCache).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('skips fixtures that are not tracked and still clears the match cache', async () => {
    vi.mocked(apiFootball.get).mockResolvedValue({
      response: [liveFixture(50, 1, 0)],
    } as Awaited<ReturnType<typeof apiFootball.get>>);
    vi.mocked(prisma.match.findUnique).mockResolvedValue(null);

    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
      updated: 0,
      events: 0,
      errors: 0,
      skipped: false,
    });
    expect(prisma.match.update).not.toHaveBeenCalled();
    expect(invalidateCache).toHaveBeenCalledWith('matches:*');
  });

  it('broadcasts a score change and a new event, then ignores a duplicate event', async () => {
    vi.mocked(prisma.match.findUnique).mockResolvedValue({
      id: 'match-1',
      homeScore: 0,
      awayScore: 0,
      status: 'SCHEDULED',
    } as never);
    vi.mocked(apiFootball.get).mockImplementation(async (endpoint: string) => {
      if (endpoint === '/fixtures') {
        return { response: [liveFixture(77, 1, 0)] } as Awaited<ReturnType<typeof apiFootball.get>>;
      }
      return {
        response: [
          event('Goal', 'Normal Goal', 18, 55),
          event('Card', 'Yellow Card', 23, 55),
          event('Card', 'Red Card', 40, null),
          event('Card', 'Manager card', 41, null),
          event('subst', 'Substitution 1', 60, 55),
          event('Var', 'Goal cancelled', 61, 55),
          event('Offside', 'Offside', 62, 999),
        ],
      } as Awaited<ReturnType<typeof apiFootball.get>>;
    });
    vi.mocked(prisma.player.findUnique).mockImplementation(async (args) => {
      const externalId = (args as { where: { externalId: number } }).where.externalId;
      if (externalId === 999) return null;
      return { id: 'player-55' } as Awaited<ReturnType<typeof prisma.player.findUnique>>;
    });
    // Already stored by an earlier tick, unchanged: no new row, no emit.
    storedEvents.push({
      id: 'existing',
      matchId: 'match-1',
      teamId: 'team-10',
      playerId: null,
      eventType: 'OFFSIDE',
      minute: 62,
      extraMinute: null,
      detail: 'Offside',
      playerName: 'Pepe',
      sourceKey: '10:Offside:62:0:999',
      createdAt: new Date(0),
    });

    const result = await syncLiveMatchesService.syncLive();

    expect(result).toEqual({ updated: 1, events: 6, errors: 0, skipped: false });
    expect(apiFootball.get).toHaveBeenCalledWith(
      '/fixtures',
      { live: '39-140-2' },
      { schema: apiFootballFixtureSchema, retries: 0 },
    );
    expect(apiFootball.get).toHaveBeenCalledWith(
      '/fixtures/events',
      { fixture: 77 },
      { schema: apiFootballFixtureEventSchema, retries: 0 },
    );
    expect(prisma.match.update).toHaveBeenCalledWith({
      where: { id: 'match-1' },
      data: {
        status: 'LIVE',
        statusShort: '1H',
        homeScore: 1,
        awayScore: 0,
        penaltyHome: null,
        penaltyAway: null,
      },
    });
    expect(to).toHaveBeenCalledWith('match:match-1');
    expect(to).toHaveBeenCalledWith('live-matches');
    expect(emit).toHaveBeenCalledWith('match:update', {
      matchId: 'match-1',
      homeScore: 1,
      awayScore: 0,
      status: 'LIVE',
    });
    const created = storedEvents.slice(1);
    expect(storedEvents).toHaveLength(7);
    expect(created.map((item) => item.eventType)).toEqual([
      'GOAL',
      'YELLOW_CARD',
      'RED_CARD',
      'CARD',
      'SUBSTITUTION',
      'VAR',
    ]);
    expect(created[2]?.playerId).toBeNull();
    expect(created[5]?.playerId).toBe('player-55');
    expect(emit).toHaveBeenCalledWith(
      'match:event',
      expect.objectContaining({ eventType: 'GOAL', detail: 'Normal Goal', playerName: 'Pepe' }),
    );
    expect(emit).not.toHaveBeenCalledWith('match:event', expect.objectContaining({ minute: 62 }));
    expect(emit).not.toHaveBeenCalledWith('match:event:updated', expect.anything());
  });

  it('does not broadcast when the score and live status are unchanged', async () => {
    vi.mocked(prisma.match.findUnique).mockResolvedValue({
      id: 'match-1',
      homeScore: 1,
      awayScore: 0,
      status: 'LIVE',
    } as never);
    vi.mocked(apiFootball.get).mockImplementation(async (endpoint: string) => {
      if (endpoint === '/fixtures') {
        return { response: [liveFixture(77, 1, 0)] } as Awaited<ReturnType<typeof apiFootball.get>>;
      }
      return { response: [] } as Awaited<ReturnType<typeof apiFootball.get>>;
    });

    await syncLiveMatchesService.syncLive();

    expect(emit).not.toHaveBeenCalled();
  });

  it('keeps null goals null', async () => {
    vi.mocked(prisma.match.findUnique).mockResolvedValue({
      id: 'match-1',
      homeScore: null,
      awayScore: null,
      status: 'LIVE',
    } as never);
    vi.mocked(apiFootball.get).mockImplementation(async (endpoint: string) => {
      if (endpoint === '/fixtures') {
        return { response: [liveFixture(77, null, null)] } as Awaited<
          ReturnType<typeof apiFootball.get>
        >;
      }
      return { response: [] } as Awaited<ReturnType<typeof apiFootball.get>>;
    });

    await syncLiveMatchesService.syncLive();

    expect(prisma.match.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ homeScore: null, awayScore: null }),
      }),
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it('maps a half-time fixture from the live feed to PAUSED and keeps null scores null', async () => {
    vi.mocked(prisma.match.findUnique).mockResolvedValue({
      id: 'match-1',
      homeScore: null,
      awayScore: null,
      status: 'LIVE',
    } as never);
    vi.mocked(apiFootball.get).mockImplementation(async (endpoint: string) => {
      if (endpoint === '/fixtures') {
        return { response: [liveFixture(77, null, null, 'HT')] } as Awaited<
          ReturnType<typeof apiFootball.get>
        >;
      }
      return { response: [] } as Awaited<ReturnType<typeof apiFootball.get>>;
    });

    await syncLiveMatchesService.syncLive();

    expect(prisma.match.update).toHaveBeenCalledWith({
      where: { id: 'match-1' },
      data: {
        status: 'PAUSED',
        statusShort: 'HT',
        homeScore: null,
        awayScore: null,
        penaltyHome: null,
        penaltyAway: null,
      },
    });
    expect(emit).toHaveBeenCalledWith('match:update', {
      matchId: 'match-1',
      homeScore: null,
      awayScore: null,
      status: 'PAUSED',
    });
  });

  it('stores the shoot-out score while penalties are in progress', async () => {
    vi.mocked(prisma.match.findUnique).mockResolvedValue({
      id: 'match-1',
      homeScore: 1,
      awayScore: 1,
      status: 'LIVE',
    } as never);
    vi.mocked(apiFootball.get).mockImplementation(async (endpoint: string) => {
      if (endpoint === '/fixtures') {
        return {
          response: [{ ...liveFixture(77, 1, 1, 'P'), score: { penalty: { home: 2, away: 1 } } }],
        } as Awaited<ReturnType<typeof apiFootball.get>>;
      }
      return { response: [] } as Awaited<ReturnType<typeof apiFootball.get>>;
    });

    await syncLiveMatchesService.syncLive();

    expect(prisma.match.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'LIVE', penaltyHome: 2, penaltyAway: 1 }),
      }),
    );
  });

  it('keeps the stored status for an unknown live status code', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.mocked(prisma.match.findUnique).mockResolvedValue({
      id: 'match-1',
      homeScore: 0,
      awayScore: 0,
      status: 'PAUSED',
    } as never);
    vi.mocked(apiFootball.get).mockImplementation(async (endpoint: string) => {
      if (endpoint === '/fixtures') {
        return { response: [liveFixture(77, 0, 0, 'ZZZ')] } as Awaited<
          ReturnType<typeof apiFootball.get>
        >;
      }
      return { response: [] } as Awaited<ReturnType<typeof apiFootball.get>>;
    });

    await syncLiveMatchesService.syncLive();

    expect(prisma.match.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'PAUSED', statusShort: 'ZZZ' }),
      }),
    );
    expect(warnSpy).toHaveBeenCalledWith({ statusShort: 'ZZZ' }, expect.any(String));
    expect(emit).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('keeps going when socket.io, an event team, or a downstream call fails', async () => {
    vi.mocked(prisma.match.findUnique)
      .mockResolvedValueOnce({ id: 'match-1', homeScore: 0, awayScore: 0, status: 'LIVE' } as never)
      .mockResolvedValueOnce({
        id: 'match-2',
        homeScore: 0,
        awayScore: 0,
        status: 'LIVE',
      } as never);
    vi.mocked(getSocketIO).mockImplementation(() => {
      throw new Error('socket not ready');
    });
    vi.mocked(apiFootball.get).mockImplementation(
      async (endpoint: string, params?: Record<string, string | number>) => {
        if (endpoint === '/fixtures') {
          return {
            response: [liveFixture(1, 2, 0), liveFixture(2, 0, 1)],
          } as Awaited<ReturnType<typeof apiFootball.get>>;
        }
        if (params?.fixture === 1) {
          return { response: [event('Goal', 'Normal Goal', 5, 55)] } as Awaited<
            ReturnType<typeof apiFootball.get>
          >;
        }
        throw new Error('events down');
      },
    );
    vi.mocked(prisma.team.findUnique).mockResolvedValueOnce(null);

    const result = await syncLiveMatchesService.syncLive();

    expect(result.updated).toBe(2);
    expect(result.events).toBe(0);
    expect(result.errors).toBe(1);
    expect(prisma.matchEvent.createManyAndReturn).not.toHaveBeenCalled();
  });

  describe('event identity', () => {
    let eventPayload: ReturnType<typeof event>[];

    beforeEach(() => {
      eventPayload = [];
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: 'match-1',
        homeScore: 2,
        awayScore: 0,
        status: 'LIVE',
      } as never);
      vi.mocked(apiFootball.get).mockImplementation(async (endpoint: string) => {
        if (endpoint === '/fixtures') {
          return { response: [liveFixture(77, 2, 0, '2H')] } as Awaited<
            ReturnType<typeof apiFootball.get>
          >;
        }
        return { response: eventPayload } as Awaited<ReturnType<typeof apiFootball.get>>;
      });
    });

    function emitted(name: string): unknown[] {
      return emit.mock.calls
        .filter((call: unknown[]) => call[0] === name)
        .map((call: unknown[]) => call[1]);
    }

    it('stores two goals by the same team at 90+2 and 90+5 as two rows', async () => {
      eventPayload = [
        event('Goal', 'Normal Goal', 90, 55, 2),
        event('Goal', 'Normal Goal', 90, 55, 5),
      ];

      const result = await syncLiveMatchesService.syncLive();

      expect(result.events).toBe(2);
      expect(storedEvents.map((row) => [row.minute, row.extraMinute, row.sourceKey])).toEqual([
        [90, 2, '10:Goal:90:2:55'],
        [90, 5, '10:Goal:90:5:55'],
      ]);
      // Each event goes to the match room and the live room.
      expect(emitted('match:event')).toHaveLength(4);
      expect(emitted('match:event')[0]).toEqual({
        id: 'event-1',
        matchId: 'match-1',
        teamId: 'team-10',
        playerId: 'player-55',
        eventType: 'GOAL',
        minute: 90,
        extraMinute: 2,
        detail: 'Normal Goal',
        playerName: 'Pepe',
        createdAt: new Date(0),
      });
    });

    it('creates no rows and emits nothing when the same payload comes twice', async () => {
      eventPayload = [
        event('Goal', 'Normal Goal', 90, 55, 2),
        event('Card', 'Yellow Card', 90, 55, 3),
        event('subst', 'Substitution 1', 90, null, 4),
      ];

      await syncLiveMatchesService.syncLive();
      emit.mockClear();
      const second = await syncLiveMatchesService.syncLive();

      expect(second.events).toBe(0);
      expect(storedEvents).toHaveLength(3);
      expect(emitted('match:event')).toHaveLength(0);
      expect(emitted('match:event:updated')).toHaveLength(0);
      expect(prisma.matchEvent.updateMany).not.toHaveBeenCalled();
    });

    it('does not add a row when the assist is filled in on a later tick', async () => {
      eventPayload = [event('Goal', 'Normal Goal', 90, 55, 2)];
      await syncLiveMatchesService.syncLive();
      emit.mockClear();

      eventPayload = [
        { ...event('Goal', 'Normal Goal', 90, 55, 2), assist: { id: 7, name: 'Otávio' } },
      ];
      const second = await syncLiveMatchesService.syncLive();

      expect(second.events).toBe(0);
      expect(storedEvents).toHaveLength(1);
      expect(emitted('match:event')).toHaveLength(0);
    });

    it('updates the row in place and emits match:event:updated once when the detail is corrected', async () => {
      eventPayload = [event('Goal', 'Normal Goal', 90, 55, 2)];
      await syncLiveMatchesService.syncLive();
      emit.mockClear();

      eventPayload = [
        { ...event('Goal', 'Own Goal', 90, 55, 2), assist: { id: 7, name: 'Otávio' } },
      ];
      const second = await syncLiveMatchesService.syncLive();

      expect(second.events).toBe(0);
      expect(storedEvents).toHaveLength(1);
      expect(storedEvents[0]).toMatchObject({ eventType: 'OWN_GOAL', detail: 'Own Goal' });
      expect(emitted('match:event')).toHaveLength(0);
      expect(emitted('match:event:updated')).toEqual([
        expect.objectContaining({ id: 'event-1', eventType: 'OWN_GOAL', detail: 'Own Goal' }),
        expect.objectContaining({ id: 'event-1', eventType: 'OWN_GOAL', detail: 'Own Goal' }),
      ]);
      expect(emitted('match:event:updated')[0]).not.toHaveProperty('sourceKey');

      emit.mockClear();
      await syncLiveMatchesService.syncLive();
      expect(emitted('match:event:updated')).toHaveLength(0);
    });

    it('stores a missed penalty and a second yellow under their own types', async () => {
      eventPayload = [
        event('Goal', 'Missed Penalty', 30, 55),
        event('Card', 'Second Yellow card', 70, 55),
      ];

      await syncLiveMatchesService.syncLive();

      expect(storedEvents.map((row) => [row.eventType, row.detail])).toEqual([
        ['MISSED_PENALTY', 'Missed Penalty'],
        ['SECOND_YELLOW', 'Second Yellow card'],
      ]);
      expect(emitted('match:event')).not.toContainEqual(
        expect.objectContaining({ eventType: 'GOAL' }),
      );
    });

    it('does not emit an update when another worker changed the row first', async () => {
      eventPayload = [event('Goal', 'Normal Goal', 90, 55, 2)];
      await syncLiveMatchesService.syncLive();
      emit.mockClear();
      // The compare-and-set finds the row already changed by the other worker.
      vi.mocked(prisma.matchEvent.updateMany).mockResolvedValueOnce({ count: 0 });

      eventPayload = [event('Goal', 'Own Goal', 90, 55, 2)];
      await syncLiveMatchesService.syncLive();

      expect(emitted('match:event:updated')).toHaveLength(0);
    });

    it('counts an error when the stored row disappears between insert and read', async () => {
      eventPayload = [event('Goal', 'Normal Goal', 90, 55, 2)];
      vi.mocked(prisma.matchEvent.createManyAndReturn).mockResolvedValueOnce([]);

      const result = await syncLiveMatchesService.syncLive();

      expect(result).toMatchObject({ events: 0, errors: 1 });
      expect(emitted('match:event')).toHaveLength(0);
    });
  });

  it('counts a failed fixture update', async () => {
    vi.mocked(prisma.match.findUnique).mockResolvedValue({
      id: 'match-1',
      homeScore: 0,
      awayScore: 0,
      status: 'LIVE',
    } as never);
    vi.mocked(apiFootball.get).mockResolvedValue({
      response: [liveFixture(1, 1, 0)],
    } as Awaited<ReturnType<typeof apiFootball.get>>);
    vi.mocked(prisma.match.update).mockRejectedValue(new Error('deadlock'));

    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
      updated: 0,
      events: 0,
      errors: 1,
      skipped: false,
    });
  });

  it('keeps polling when validation dropped the only live fixture', async () => {
    vi.mocked(prisma.match.findUnique).mockResolvedValue({
      id: 'match-1',
      homeScore: 0,
      awayScore: 0,
      status: 'LIVE',
    } as never);
    vi.mocked(apiFootball.get).mockResolvedValueOnce({
      response: [],
      dropped: 1,
    } as unknown as Awaited<ReturnType<typeof apiFootball.get>>);

    const first = await syncLiveMatchesService.syncLive();

    expect(first).toEqual({ updated: 0, events: 0, errors: 1, skipped: false });
    expect(livePollGate.shouldSkip()).toBe(false);
    expect(prisma.match.findUnique).not.toHaveBeenCalled();

    vi.mocked(apiFootball.get).mockImplementation(async (endpoint: string) => {
      if (endpoint === '/fixtures') {
        return { response: [liveFixture(77, 1, 0)] } as Awaited<ReturnType<typeof apiFootball.get>>;
      }
      return { response: [] } as unknown as Awaited<ReturnType<typeof apiFootball.get>>;
    });

    const second = await syncLiveMatchesService.syncLive();

    expect(second).toEqual({ updated: 1, events: 0, errors: 0, skipped: false });
    expect(prisma.match.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { externalId: 77 } }),
    );
  });

  it('counts dropped fixtures as errors next to the valid ones', async () => {
    vi.mocked(prisma.match.findUnique).mockResolvedValue(null);
    vi.mocked(apiFootball.get).mockResolvedValue({
      response: [liveFixture(50, 1, 0)],
      dropped: 2,
    } as unknown as Awaited<ReturnType<typeof apiFootball.get>>);

    await expect(syncLiveMatchesService.syncLive()).resolves.toEqual({
      updated: 0,
      events: 0,
      errors: 2,
      skipped: false,
    });
  });

  describe('live gate', () => {
    interface Row {
      id: string;
      status: string;
      matchDate: Date;
    }

    interface Where {
      leagueId: { in: string[] };
      status: string | { in: string[] };
      matchDate: { gte?: Date; lte?: Date; lt?: Date };
    }

    // Applies the service's where clause to rows the way Postgres would, so
    // the tests check which statuses the query lets through, not its shape.
    function matches(row: Row, where: Where): boolean {
      const statusOk =
        typeof where.status === 'string'
          ? row.status === where.status
          : where.status.in.includes(row.status);
      const time = row.matchDate.getTime();
      const { gte, lte, lt } = where.matchDate;
      return (
        statusOk &&
        (gte === undefined || time >= gte.getTime()) &&
        (lte === undefined || time <= lte.getTime()) &&
        (lt === undefined || time < lt.getTime())
      );
    }

    function useRows(rows: Row[]): void {
      vi.mocked(prisma.match.findFirst).mockImplementation((async (args: { where: Where }) => {
        const row = rows.find((candidate) => matches(candidate, args.where));
        return row ? { id: row.id } : null;
      }) as never);
      vi.mocked(prisma.match.updateMany).mockImplementation((async (args: {
        where: Where;
        data: { status: string };
      }) => {
        const hit = rows.filter((row) => matches(row, args.where));
        for (const row of hit) row.status = args.data.status;
        return { count: hit.length };
      }) as never);
    }

    beforeEach(() => {
      vi.mocked(apiFootball.get).mockResolvedValue({ response: [] } as Awaited<
        ReturnType<typeof apiFootball.get>
      >);
    });

    it.each(['POSTPONED', 'CANCELLED', 'ABANDONED', 'AWARDED', 'FINISHED'])(
      'does not call API-Football when the only match in the window is %s',
      async (status) => {
        useRows([{ id: 'm1', status, matchDate: new Date() }]);

        const result = await syncLiveMatchesService.syncLive();

        expect(result.skipped).toBe(true);
        expect(apiFootball.get).not.toHaveBeenCalled();
      },
    );

    it.each(['PAUSED', 'LIVE', 'SCHEDULED'])(
      'calls API-Football when a %s match is in the window',
      async (status) => {
        useRows([{ id: 'm1', status, matchDate: new Date() }]);

        const result = await syncLiveMatchesService.syncLive();

        expect(result.skipped).toBe(false);
        expect(apiFootball.get).toHaveBeenCalledOnce();
      },
    );

    it('finishes only LIVE matches past the window and leaves PAUSED ones for the fixture sync', async () => {
      const stale = new Date(Date.now() - LIVE_KICKOFF_LOOKBACK_MS - 60_000);
      const rows: Row[] = [
        { id: 'live', status: 'LIVE', matchDate: stale },
        { id: 'paused', status: 'PAUSED', matchDate: stale },
      ];
      useRows(rows);

      const result = await syncLiveMatchesService.syncLive();

      expect(rows).toEqual([
        { id: 'live', status: 'FINISHED', matchDate: stale },
        { id: 'paused', status: 'PAUSED', matchDate: stale },
      ]);
      // A PAUSED match past the window does not keep the poll going either.
      expect(result.skipped).toBe(true);
      expect(apiFootball.get).not.toHaveBeenCalled();
    });
  });
});
