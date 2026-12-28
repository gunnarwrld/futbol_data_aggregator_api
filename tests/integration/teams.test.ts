import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { redis } from '../../src/config/redis.js';
import { apiKeyHeader, createPlayer, createTeam } from './fixtures.js';

const MISSING_ID = '00000000-0000-4000-8000-000000000088';

describe('teams API', () => {
  it('filters by name without case sensitivity', async () => {
    await createTeam({ name: 'FC Porto', shortName: 'POR' });
    await createTeam({ name: 'SL Benfica', shortName: 'BEN' });

    const response = await request(app).get('/api/v1/teams?name=porto');

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].name).toBe('FC Porto');
  });

  it('caches numeric-looking name filters separately in either order', async () => {
    await createTeam({ name: 'Club 01', shortName: 'C01' });
    await createTeam({ name: 'Club 1B', shortName: 'C1B' });

    for (const order of [
      ['01', '1'],
      ['1', '01'],
    ]) {
      await redis.flushdb();
      const results = new Map<string, string[]>();
      for (const name of order) {
        const response = await request(app).get(`/api/v1/teams?name=${name}`);
        expect(response.status).toBe(200);
        expect(response.headers['x-cache']).toBe('MISS');
        results.set(name, response.body.data.map((team: { name: string }) => team.name).sort());
      }
      expect(results.get('01')).toEqual(['Club 01']);
      expect(results.get('1')).toEqual(['Club 01', 'Club 1B']);
    }
  });

  it('creates, updates, and deletes a team', async () => {
    const auth = await apiKeyHeader();
    const created = await request(app).post('/api/v1/teams').set(auth).send({
      name: 'Sporting CP',
      shortName: 'SCP',
      stadium: 'José Alvalade',
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;

    const updated = await request(app)
      .put(`/api/v1/teams/${id}`)
      .set(auth)
      .send({ stadium: 'Alvalade' });
    expect(updated.status).toBe(200);
    expect(updated.body.data.stadium).toBe('Alvalade');

    expect((await request(app).delete(`/api/v1/teams/${id}`).set(auth)).status).toBe(204);
    expect((await request(app).get(`/api/v1/teams/${id}`)).status).toBe(404);
  });

  it('rejects deleting a team that still has players', async () => {
    const team = await createTeam();
    await createPlayer(team.id);

    const response = await request(app)
      .delete(`/api/v1/teams/${team.id}`)
      .set(await apiKeyHeader());

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('FOREIGN_KEY_ERROR');
  });

  it('returns 404 for an unknown team', async () => {
    const response = await request(app).get(`/api/v1/teams/${MISSING_ID}`);
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });
});
