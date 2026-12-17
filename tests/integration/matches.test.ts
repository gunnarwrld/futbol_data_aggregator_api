import request from 'supertest';
import { type MatchStatus } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/database.js';
import { app } from '../../src/app.js';
import { apiKeyHeader, createLeague, createMatch, createTeam } from './fixtures.js';

async function seedMatch(status: MatchStatus, minute?: number) {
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
        sourceKey: `test:${minute}`,
      },
    });
  }
  return { match, home, away, league };
}

describe('matches API', () => {
  it('returns live and paused matches with their latest events', async () => {
    await seedMatch('LIVE', 12);
    await seedMatch('PAUSED');
    await seedMatch('FINISHED', 90);
    await seedMatch('SCHEDULED');
    await seedMatch('POSTPONED');

    const response = await request(app).get('/api/v1/matches/live');

    expect(response.status).toBe(200);
    expect(response.headers['x-cache']).toBe('MISS');
    const statuses = response.body.data.map((match: { status: string }) => match.status).sort();
    expect(statuses).toEqual(['LIVE', 'PAUSED']);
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
        { matchId: included.id, teamId: home.id, eventType: 'GOAL', minute: 40, sourceKey: 'a' },
        { matchId: included.id, teamId: away.id, eventType: 'GOAL', minute: 10, sourceKey: 'b' },
        {
          matchId: included.id,
          teamId: home.id,
          eventType: 'PENALTY_GOAL',
          minute: 90,
          extraMinute: 4,
          detail: 'Penalty',
          playerName: 'Pepe',
          sourceKey: 'c',
        },
        { matchId: included.id, teamId: away.id, eventType: 'GOAL', minute: 90, sourceKey: 'd' },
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
    expect(detail.body.data.league.id).toBe(league.id);
    // Stoppage time sorts after its minute: 90 before 90+4.
    const events = detail.body.data.events as {
      minute: number;
      extraMinute: number | null;
    }[];
    expect(events.map((event) => [event.minute, event.extraMinute])).toEqual([
      [10, null],
      [40, null],
      [90, null],
      [90, 4],
    ]);
    expect(detail.body.data.events[3]).toMatchObject({
      eventType: 'PENALTY_GOAL',
      detail: 'Penalty',
      playerName: 'Pepe',
    });
    expect(detail.body.data.events[3]).not.toHaveProperty('sourceKey');
  });

  it('filters by every status value, including POSTPONED', async () => {
    const league = await createLeague();
    const home = await createTeam({ name: 'Home', shortName: 'HOM' });
    const away = await createTeam({ name: 'Away', shortName: 'AWY' });
    const postponed = await createMatch({
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
      status: 'POSTPONED',
    });
    await createMatch({
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
      status: 'SCHEDULED',
    });
    await createMatch({
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
      status: 'ABANDONED',
      homeScore: 1,
      awayScore: 0,
    });

    const response = await request(app).get('/api/v1/matches?status=POSTPONED');

    expect(response.status).toBe(200);
    expect(response.body.data.map((match: { id: string }) => match.id)).toEqual([postponed.id]);
    expect(response.body.meta.total).toBe(1);

    const abandoned = await request(app).get('/api/v1/matches?status=ABANDONED');
    expect(abandoned.body.data).toEqual([
      expect.objectContaining({ status: 'ABANDONED', homeScore: 1, awayScore: 0 }),
    ]);

    const unfiltered = await request(app).get('/api/v1/matches?status=');
    expect(unfiltered.status).toBe(200);
    expect(unfiltered.body.meta.total).toBe(3);
  });

  it('rejects an unknown status filter with 400 and does not cache it', async () => {
    const response = await request(app).get('/api/v1/matches?status=BOGUS');

    expect(response.status).toBe(400);
    // Rejected before the cache middleware runs.
    expect(response.headers['x-cache']).toBeUndefined();
    expect(response.body).toEqual({
      success: false,
      error: expect.objectContaining({
        message: 'Validation failed',
        code: 'BAD_REQUEST',
        statusCode: 400,
        details: { status: [expect.any(String)] },
      }),
    });

    // Old free-text values are rejected too.
    expect((await request(app).get('/api/v1/matches?status=IN_PLAY')).status).toBe(400);
    expect((await request(app).get('/api/v1/matches?status=live')).status).toBe(400);
    expect((await request(app).get('/api/v1/matches?status=LIVE&status=PAUSED')).status).toBe(400);
  });

  it('returns null scores for a match that has not started', async () => {
    const league = await createLeague();
    const home = await createTeam({ name: 'Home', shortName: 'HOM' });
    const away = await createTeam({ name: 'Away', shortName: 'AWY' });
    const match = await createMatch({
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
    });

    const list = await request(app).get('/api/v1/matches?status=SCHEDULED');
    expect(list.status).toBe(200);
    expect(list.body.data[0]).toEqual(
      expect.objectContaining({
        id: match.id,
        status: 'SCHEDULED',
        statusShort: null,
        homeScore: null,
        awayScore: null,
        penaltyHome: null,
        penaltyAway: null,
      }),
    );

    const detail = await request(app).get(`/api/v1/matches/${match.id}`);
    expect(detail.body.data).toEqual(expect.objectContaining({ homeScore: null, awayScore: null }));
  });

  it('rejects an unknown status at the database level', async () => {
    const league = await createLeague();
    const home = await createTeam({ name: 'Home', shortName: 'HOM' });
    const away = await createTeam({ name: 'Away', shortName: 'AWY' });

    await expect(
      prisma.$executeRaw`
        INSERT INTO "Match" ("id", "leagueId", "homeTeamId", "awayTeamId", "matchDate", "status", "updatedAt")
        VALUES ('bogus-status', ${league.id}, ${home.id}, ${away.id}, now(), 'BOGUS', now())
      `,
    ).rejects.toThrow(/MatchStatus|enum/);
    expect(await prisma.match.count()).toBe(0);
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

    expect((await request(app).delete(`/api/v1/matches/${id}`).set(auth)).status).toBe(204);
  });

  it('validates status and scores on POST and PUT with 400', async () => {
    const league = await createLeague();
    const home = await createTeam({ name: 'Home', shortName: 'HOM' });
    const away = await createTeam({ name: 'Away', shortName: 'AWY' });
    const auth = await apiKeyHeader();
    const body = {
      leagueId: league.id,
      homeTeamId: home.id,
      awayTeamId: away.id,
      matchDate: '2026-05-10T19:00:00.000Z',
    };

    const invalidPost = await request(app)
      .post('/api/v1/matches')
      .set(auth)
      .send({ ...body, status: 'BOGUS' });
    expect(invalidPost.status).toBe(400);
    expect(invalidPost.body.error).toEqual(
      expect.objectContaining({
        code: 'BAD_REQUEST',
        message: 'Validation failed',
        details: { status: [expect.any(String)] },
      }),
    );

    const missingStatus = await request(app).post('/api/v1/matches').set(auth).send(body);
    expect(missingStatus.status).toBe(400);

    const negativeScore = await request(app)
      .post('/api/v1/matches')
      .set(auth)
      .send({ ...body, status: 'FINISHED', homeScore: -1, awayScore: 1.5 });
    expect(negativeScore.status).toBe(400);
    expect(Object.keys(negativeScore.body.error.details).sort()).toEqual([
      'awayScore',
      'homeScore',
    ]);
    expect(await prisma.match.count()).toBe(0);

    const postponed = await request(app)
      .post('/api/v1/matches')
      .set(auth)
      .send({ ...body, status: 'POSTPONED', homeScore: null, awayScore: null });
    expect(postponed.status).toBe(201);
    expect(postponed.body.data).toEqual(
      expect.objectContaining({ status: 'POSTPONED', homeScore: null, awayScore: null }),
    );
    const id = postponed.body.data.id as string;

    const invalidPut = await request(app)
      .put(`/api/v1/matches/${id}`)
      .set(auth)
      .send({ status: 'IN_PLAY' });
    expect(invalidPut.status).toBe(400);
    expect(invalidPut.body.error.details).toEqual({ status: [expect.any(String)] });

    const invalidPenalty = await request(app)
      .put(`/api/v1/matches/${id}`)
      .set(auth)
      .send({ penaltyHome: 'four' });
    expect(invalidPenalty.status).toBe(400);

    // status is optional on PUT, so a score-only update still works.
    const scoreOnly = await request(app)
      .put(`/api/v1/matches/${id}`)
      .set(auth)
      .send({ homeScore: 3, awayScore: 0, penaltyHome: null });
    expect(scoreOnly.status).toBe(200);
    expect(scoreOnly.body.data).toEqual(
      expect.objectContaining({ status: 'POSTPONED', homeScore: 3, awayScore: 0 }),
    );

    // Without a key the request is refused before the body is checked.
    const anonymous = await request(app).put(`/api/v1/matches/${id}`).send({ status: 'BOGUS' });
    expect(anonymous.status).toBe(401);
  });
});
