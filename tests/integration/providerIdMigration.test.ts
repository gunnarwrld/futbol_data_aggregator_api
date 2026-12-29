import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/database.js';
import { createLeague, createTeam } from './fixtures.js';

const migration = readFileSync(
  path.join(
    import.meta.dirname,
    '../../prisma/migrations/20261229120100_switch_to_football_data_ids/migration.sql',
  ),
  'utf8',
);

async function runMigration(): Promise<void> {
  const statements = migration
    .replace(/^--.*$/gm, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

  for (const statement of statements) {
    await prisma.$executeRawUnsafe(statement);
  }
}

async function leagueExternalId(id: string): Promise<number | null | undefined> {
  return (await prisma.league.findUnique({ where: { id } }))?.externalId;
}

describe('switch to football-data.org ids', () => {
  it('keeps the three default leagues and gives them their new ids', async () => {
    const premier = await createLeague({ name: 'Premier League', externalId: 39 });
    const laLiga = await createLeague({ name: 'La Liga', externalId: 140 });
    const champions = await createLeague({ name: 'UEFA Champions League', externalId: 2 });
    const manual = await createLeague({ name: 'Added by hand' });

    await runMigration();

    expect(await leagueExternalId(premier.id)).toBe(2021);
    expect(await leagueExternalId(laLiga.id)).toBe(2014);
    expect(await leagueExternalId(champions.id)).toBe(2001);
    expect(await leagueExternalId(manual.id)).toBeNull();
  });

  it('detaches old team ids, which name other clubs at the new provider, and keeps the rows', async () => {
    const team = await createTeam({ externalId: 57 });

    await runMigration();

    expect(await prisma.team.findUnique({ where: { id: team.id } })).toMatchObject({
      name: team.name,
      externalId: null,
    });
  });

  it('does not collide with a league that already has the new id', async () => {
    const old = await createLeague({ externalId: 39 });
    const current = await createLeague({ externalId: 2021 });

    await runMigration();

    expect(await leagueExternalId(old.id)).toBe(39);
    expect(await leagueExternalId(current.id)).toBe(2021);
  });
});
