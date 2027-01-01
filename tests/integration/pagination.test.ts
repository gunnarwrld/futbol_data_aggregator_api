import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { prisma } from '../../src/config/database.js';
import { createLeague, createTeam } from './fixtures.js';

const ROWS = 30;
const PAGE_SIZE = 4;

/** Every row gets the same value in the default sort column, so only the tie-breaker orders them. */
async function seedTiedRows(): Promise<void> {
  const league = await createLeague({ name: 'Tied' });
  const team = await createTeam({ name: 'Tied' });
  const rows = Array.from({ length: ROWS - 1 });

  await prisma.league.createMany({
    data: rows.map(() => ({ name: 'Tied', country: 'Portugal', season: '2025/2026' })),
  });
  await prisma.team.createMany({
    data: rows.map(() => ({ name: 'Tied', shortName: 'TIE', stadium: 'Ground' })),
  });
  await prisma.player.createMany({
    data: [...rows, undefined].map((_, index) => ({
      teamId: team.id,
      name: 'Tied',
      position: 'Forward',
      jerseyNumber: index + 1,
    })),
  });
  await prisma.match.createMany({
    data: [...rows, undefined].map(() => ({
      leagueId: league.id,
      homeTeamId: team.id,
      awayTeamId: team.id,
      matchDate: new Date('2026-05-01T15:00:00.000Z'),
      status: 'SCHEDULED' as const,
    })),
  });
}

async function readAllPages(resource: string, sortOrder: string): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= Math.ceil(ROWS / PAGE_SIZE); page++) {
    const response = await request(app).get(
      `/api/v1/${resource}?page=${page}&limit=${PAGE_SIZE}&sortOrder=${sortOrder}`,
    );
    expect(response.status).toBe(200);
    ids.push(...response.body.data.map((row: { id: string }) => row.id));
  }
  return ids;
}

describe('pagination', () => {
  it.each(['leagues', 'teams', 'players', 'matches'])(
    'lists every one of the %s exactly once when the sort value is the same',
    async (resource) => {
      await seedTiedRows();

      for (const sortOrder of ['asc', 'desc']) {
        const ids = await readAllPages(resource, sortOrder);
        expect(ids).toHaveLength(ROWS);
        expect(new Set(ids).size).toBe(ROWS);
        expect(ids).toEqual([...ids].sort());
      }
    },
  );
});
