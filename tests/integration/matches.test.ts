import request from 'supertest';
import { footballData } from '../../src/integrations/footballData.js';
import { syncLiveMatchesService } from '../../src/services/syncLiveMatches.service.js';
import { livePollGate } from '../../src/services/livePollGate.js';
import { providerMatch } from '../unit/footballDataFixtures.js';
import { describe, expect, it, vi } from 'vitest';
import { redis } from '../../src/config/redis.js';
import { invalidateCache } from '../../src/middleware/cache.js';
import { prisma } from '../../src/config/database.js';
import { app } from '../../src/app.js';
import { apiKeyHeader, createLeague, createMatch, createTeam } from './fixtures.js';

async function seedMatch(
  status: 'LIVE' | 'IN_PLAY' | 'PAUSED' | 'FINISHED' | 'SCHEDULED',
  minute?: number,
) {
  const league = await createLeague();
  const home = await createTeam({ name: `Home ${status}`, shortName: status.slice(0, 3) });
  const away = await createTeam({ name: `Away ${status}`, shortName: `A${status.slice(0, 2)}` });
  const match = await createMatch({
    leagueId: league.id,
    homeTeamId: home.id,
    awayTeamId: away.id,
    status,
    homeScore: status === 'FINISHED' ? 2 : 1,
    awayScore: 0,
  });
  if (minute !== undefined) {
    await prisma.matchEvent.create({
      data: {
        matchId: match.id,
        teamId: home.id,
        eventType: 'GOAL',
        minute,
      },
    });
  }
  return { match, home, away, league };
}

describe('matches API', () => {
  it('refreshes cached date filters after a kickoff moves', async () => {
    const { league, match } = await seedMatch('SCHEDULED');
    const now = Date.now();
    const utcDate = new Date(now + 86_400_000).toISOString();
    await prisma.league.update({ where: { id: league.id }, data: { externalId: 2021 } });
    await prisma.match.update({
      where: { id: match.id },
      data: { externalId: 77, matchDate: new Date(now) },
    });
    const path = '/api/v1/matches?startDate=' + utcDate;
    expect((await request(app).get(path)).body.data).toHaveLength(0);
    const provider = vi
      .spyOn(footballData, 'getMatchesBetween')
      .mockResolvedValue([providerMatch({ id: 77, status: 'SCHEDULED', score: [1, 0], utcDate })]);
    livePollGate.clear();
    try {
      await syncLiveMatchesService.syncLive();
      expect((await request(app).get(path)).body.data).toMatchObject([
        { id: match.id, matchDate: utcDate },
      ]);
    } finally {
      provider.mockRestore();
      livePollGate.clear();
    }
  });

  it('returns live, in-play, and paused matches with their latest events', async () => {
    await seedMatch('LIVE', 12);
    await seedMatch('IN_PLAY');
    await seedMatch('PAUSED');
    await seedMatch('FINISHED', 90);
    await seedMatch('SCHEDULED');

    const response = await request(app).get('/api/v1/matches/live');

    expect(response.status).toBe(200);
    expect(response.headers['x-cache']).toBe('MISS');
    const statuses = response.body.data.map((match: { status: string }) => match.status).sort();
    expect(statuses).toEqual(['IN_PLAY', 'LIVE', 'PAUSED']);
    const live = response.body.data.find((match: { status: string }) => match.status === 'LIVE');
    expect(live.events).toHaveLength(1);
    expect(live.homeTeam.shortName).toBe('LIV');
  });

  it('filters by team, status, and date and returns events in minute order', async () => {
    const league = await createLeague();
    const home = await createTeam({ name: 'FC Porto', shortName: 'POR' });
    const away = await createTeam({ name: 'SL Benfica', shortName: 'BEN' });
    const other = await createTeam({ name: 'SC Braga', shortName: 'SCB' });
    const included = await createMatch({
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
      status: 'FINISHED',
      matchDate: new Date('2026-05-01T18:00:00.000Z'),
      homeScore: 2,
      awayScore: 1,
    });
    await createMatch({
      leagueId: league.id,
      homeTeamId: other.id,
      awayTeamId: away.id,
      status: 'SCHEDULED',
      matchDate: new Date('2026-06-01T18:00:00.000Z'),
    });
    await prisma.matchEvent.createMany({
      data: [
        { matchId: included.id, teamId: home.id, eventType: 'GOAL', minute: 40 },
        { matchId: included.id, teamId: away.id, eventType: 'GOAL', minute: 10 },
      ],
    });

    const list = await request(app).get(
      `/api/v1/matches?teamId=${home.id}&status=FINISHED&startDate=2026-05-01T00:00:00.000Z&endDate=2026-05-02T00:00:00.000Z`,
    );
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].homeScore).toBe(2);

    const detail = await request(app).get(`/api/v1/matches/${included.id}`);
    expect(detail.status).toBe(200);
    expect(detail.headers['x-cache']).toBe('MISS');
    expect(detail.body.data.league.id).toBe(league.id);
    expect(detail.body.data.events.map((event: { minute: number }) => event.minute)).toEqual([
      10, 40,
    ]);

    const cachedDetail = await request(app).get(`/api/v1/matches/${included.id}`);
    expect(cachedDetail.headers['x-cache']).toBe('HIT');
  });

  it('returns a saved score when Redis rejects both version writes', async () => {
    const { match } = await seedMatch('LIVE');
    const auth = await apiKeyHeader();
    const path = '/api/v1/matches/' + match.id;
    await request(app).get(path).expect(200);
    await request(app).get(path).expect('X-Cache', 'HIT');
    const failure = new Error('version write failed');
    const set = vi
      .spyOn(redis, 'set')
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure);
    try {
      await request(app).put(path).set(auth).send({ homeScore: 3 }).expect(200);
      expect(set).toHaveBeenCalledWith('cachever:matches', expect.any(String));
      const fresh = await request(app).get(path).expect('X-Cache', 'BYPASS');
      expect(fresh.body.data.homeScore).toBe(3);
    } finally {
      set.mockRestore();
      await invalidateCache('matches:*');
    }
    await request(app).get(path).expect('X-Cache', 'MISS');
    await request(app).get(path).expect('X-Cache', 'HIT');
  });

  it('creates and updates a match through the HTTP API', async () => {
    const league = await createLeague();
    const home = await createTeam({ name: 'Home', shortName: 'HOM' });
    const away = await createTeam({ name: 'Away', shortName: 'AWY' });

    const auth = await apiKeyHeader();
    const created = await request(app).post('/api/v1/matches').set(auth).send({
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
      matchDate: '2026-05-10T19:00:00.000Z',
      status: 'SCHEDULED',
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;

    const updated = await request(app).put(`/api/v1/matches/${id}`).set(auth).send({
      status: 'LIVE',
      homeScore: 1,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toEqual(expect.objectContaining({ status: 'LIVE', homeScore: 1 }));

    const cachedBeforeWrite = await request(app).get(`/api/v1/matches/${id}`);
    expect(cachedBeforeWrite.headers['x-cache']).toBe('MISS');
    expect((await request(app).get(`/api/v1/matches/${id}`)).headers['x-cache']).toBe('HIT');

    const afterWrite = await request(app).put(`/api/v1/matches/${id}`).set(auth).send({
      homeScore: 2,
    });
    expect(afterWrite.status).toBe(200);

    const fresh = await request(app).get(`/api/v1/matches/${id}`);
    expect(fresh.headers['x-cache']).toBe('MISS');
    expect(fresh.body.data.homeScore).toBe(2);

    expect((await request(app).delete(`/api/v1/matches/${id}`).set(auth)).status).toBe(204);
  });

  it('returns postponed matches and null scores for a match that has not started', async () => {
    const league = await createLeague();
    const home = await createTeam({ name: 'Home P', shortName: 'HPO' });
    const away = await createTeam({ name: 'Away P', shortName: 'APO' });
    await createMatch({
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
      status: 'POSTPONED',
      homeScore: null,
      awayScore: null,
    });

    const list = await request(app).get('/api/v1/matches?status=POSTPONED');
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toEqual(
      expect.objectContaining({ status: 'POSTPONED', homeScore: null, awayScore: null }),
    );
  });

  it('rejects an unknown match status at the database', async () => {
    const league = await createLeague();
    const home = await createTeam({ name: 'Home U', shortName: 'HUM' });
    const away = await createTeam({ name: 'Away U', shortName: 'AUM' });

    await expect(
      prisma.$executeRaw`
        INSERT INTO "Match" ("id", "leagueId", "homeTeamId", "awayTeamId", "matchDate", "status", "updatedAt")
        VALUES ('unknown-status', ${league.id}, ${home.id}, ${away.id}, NOW(), 'NOPE', NOW())
      `,
    ).rejects.toThrow();
  });

  it('answers 400 with the known statuses when the status filter is not one of them', async () => {
    const unknown = await request(app).get('/api/v1/matches?status=NOPE');

    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe('BAD_REQUEST');
    expect(unknown.body.error.message).toContain('POSTPONED');

    const repeated = await request(app).get('/api/v1/matches?status=LIVE&status=FINISHED');
    expect(repeated.status).toBe(400);
  });

  it('treats an empty status filter as no filter', async () => {
    await seedMatch('SCHEDULED');

    const response = await request(app).get('/api/v1/matches?status=');

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
  });

  it('answers 400 when a match is written with an unknown status', async () => {
    const { match } = await seedMatch('SCHEDULED');
    const headers = await apiKeyHeader();

    const response = await request(app)
      .put(`/api/v1/matches/${match.id}`)
      .set(headers)
      .send({ status: 'NOPE' });

    expect(response.status).toBe(400);
  });
});
