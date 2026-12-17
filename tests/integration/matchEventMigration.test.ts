import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Runs the match event identity migration against a database that holds
 * events stored before it.
 *
 * Same approach as matchStatusMigration.test.ts: a database of its own next
 * to the test database (name suffixed `_event_mig`), migrated up to the one
 * before this migration, seeded with legacy events, then migrated with this
 * file. The database is dropped afterwards.
 */

const MIGRATIONS_DIR = path.join(import.meta.dirname, '../../prisma/migrations');
const LAST_LEGACY_MIGRATION = '20261217130503_match_status_enum';

const migrationNames = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
const legacyMigrations = migrationNames.filter((name) => name <= LAST_LEGACY_MIGRATION);
const identityMigration = migrationNames.find((name) => name.endsWith('_match_event_identity'));
if (!identityMigration) {
  throw new Error('The match event identity migration is missing from prisma/migrations');
}

function migrationSql(name: string): string {
  return readFileSync(path.join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8');
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set');
}
const baseUrl = new URL(databaseUrl);
const database = `${decodeURIComponent(baseUrl.pathname.replace(/^\//, ''))}_event_mig`;
if (!/^[A-Za-z0-9_]+$/.test(database)) {
  throw new Error(`Refusing to create a database named "${database}"`);
}
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';
const scratchUrl = new URL(baseUrl);
scratchUrl.pathname = `/${database}`;

async function withAdmin(run: (client: pg.Client) => Promise<void>): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    await run(admin);
  } finally {
    await admin.end();
  }
}

interface Row {
  id: string;
  sourceKey: string;
  extraMinute: number | null;
  detail: string | null;
  playerName: string | null;
}

describe('match event identity migration', () => {
  let client: pg.Client;

  beforeAll(async () => {
    await withAdmin(async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
      await admin.query(`CREATE DATABASE "${database}"`);
    });

    client = new pg.Client({ connectionString: scratchUrl.toString() });
    await client.connect();

    for (const name of legacyMigrations) {
      await client.query(migrationSql(name));
    }

    // Two legacy rows that the old dedupe key treated as different events
    // and one exact duplicate of the first, as two racing workers left it.
    await client.query(`
      INSERT INTO "League" ("id", "name", "country", "season", "updatedAt")
      VALUES ('league', 'Liga', 'Portugal', '2024', now());
      INSERT INTO "Team" ("id", "name", "shortName", "stadium", "updatedAt")
      VALUES ('home', 'Home', 'HOM', 'Home Ground', now()),
             ('away', 'Away', 'AWY', 'Away Ground', now());
      INSERT INTO "Match"
        ("id", "leagueId", "homeTeamId", "awayTeamId", "matchDate", "status", "updatedAt")
      VALUES ('match', 'league', 'home', 'away', now(), 'LIVE', now());
      INSERT INTO "MatchEvent" ("id", "matchId", "teamId", "eventType", "minute")
      VALUES ('goal-a', 'match', 'home', 'GOAL', 90),
             ('goal-b', 'match', 'home', 'GOAL', 90),
             ('card', 'match', 'away', 'YELLOW_CARD', 12);
    `);

    await client.query(migrationSql(identityMigration));
  });

  afterAll(async () => {
    await client.end();
    await withAdmin(async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
    });
  });

  it('finds the migrations it needs', () => {
    expect(legacyMigrations).toContain(LAST_LEGACY_MIGRATION);
    expect(identityMigration > LAST_LEGACY_MIGRATION).toBe(true);
  });

  it('gives every legacy row its own legacy key and leaves the new fields empty', async () => {
    const { rows } = await client.query<Row>(
      `SELECT "id", "sourceKey", "extraMinute", "detail", "playerName"
       FROM "MatchEvent" ORDER BY "id"`,
    );

    const empty = { extraMinute: null, detail: null, playerName: null };
    expect(rows).toEqual([
      { id: 'card', sourceKey: 'legacy:card', ...empty },
      { id: 'goal-a', sourceKey: 'legacy:goal-a', ...empty },
      { id: 'goal-b', sourceKey: 'legacy:goal-b', ...empty },
    ]);
  });

  it('creates the unique index and makes sourceKey required', async () => {
    const index = await client.query<{ indexdef: string }>(
      `SELECT "indexdef" FROM pg_indexes
       WHERE tablename = 'MatchEvent' AND indexname = 'MatchEvent_matchId_sourceKey_key'`,
    );
    expect(index.rows[0]?.indexdef).toMatch(/CREATE UNIQUE INDEX .*\("matchId", "sourceKey"\)/);

    await expect(
      client.query(`
        INSERT INTO "MatchEvent" ("id", "matchId", "teamId", "eventType", "minute", "sourceKey")
        VALUES ('dup', 'match', 'home', 'GOAL', 90, 'legacy:goal-a')
      `),
    ).rejects.toThrow(/duplicate key value violates unique constraint/);

    await expect(
      client.query(`
        INSERT INTO "MatchEvent" ("id", "matchId", "teamId", "eventType", "minute")
        VALUES ('no-key', 'match', 'home', 'GOAL', 91)
      `),
    ).rejects.toThrow(/null value in column "sourceKey"/);
  });
});
