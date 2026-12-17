import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Runs the MatchStatus migration against a database that holds legacy rows.
 *
 * The shared test database is already fully migrated by globalSetup and
 * truncated before every test, so it cannot be put back in the old state.
 * This file creates its own database next to it (same server, name suffixed
 * `_status_mig`), applies the committed migrations up to the one before
 * MatchStatus, inserts rows with the old free-text statuses, then applies the
 * MatchStatus migration file. The database is dropped afterwards.
 */

const MIGRATIONS_DIR = path.join(import.meta.dirname, '../../prisma/migrations');
const LAST_LEGACY_MIGRATION = '20261113010000_add_api_key_is_admin';

const migrationNames = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
const legacyMigrations = migrationNames.filter((name) => name <= LAST_LEGACY_MIGRATION);
const statusMigration = migrationNames.find((name) => name.endsWith('_match_status_enum'));
if (!statusMigration) {
  throw new Error('The MatchStatus migration is missing from prisma/migrations');
}

function migrationSql(name: string): string {
  return readFileSync(path.join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8');
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set');
}
const baseUrl = new URL(databaseUrl);
const database = `${decodeURIComponent(baseUrl.pathname.replace(/^\//, ''))}_status_mig`;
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
  status: string;
  statusShort: string | null;
  homeScore: number | null;
  awayScore: number | null;
  penaltyHome: number | null;
  penaltyAway: number | null;
}

describe('MatchStatus migration', () => {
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

    await client.query(`
      INSERT INTO "League" ("id", "name", "country", "season", "updatedAt")
      VALUES ('league', 'Liga', 'Portugal', '2024', now());
      INSERT INTO "Team" ("id", "name", "shortName", "stadium", "updatedAt")
      VALUES ('home', 'Home', 'HOM', 'Home Ground', now()),
             ('away', 'Away', 'AWY', 'Away Ground', now());
      INSERT INTO "Match"
        ("id", "leagueId", "homeTeamId", "awayTeamId", "matchDate", "status", "homeScore", "awayScore", "updatedAt")
      VALUES
        ('scheduled', 'league', 'home', 'away', now(), 'SCHEDULED', 0, 0, now()),
        ('finished',  'league', 'home', 'away', now(), 'FINISHED',  2, 1, now()),
        ('live',      'league', 'home', 'away', now(), 'LIVE',      1, 0, now()),
        ('unknown',   'league', 'home', 'away', now(), 'IN_PLAY',   3, 3, now());
    `);

    await client.query(migrationSql(statusMigration));
  });

  afterAll(async () => {
    await client.end();
    await withAdmin(async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
    });
  });

  it('finds the migrations it needs', () => {
    expect(legacyMigrations).toContain(LAST_LEGACY_MIGRATION);
    expect(statusMigration > LAST_LEGACY_MIGRATION).toBe(true);
  });

  it('maps legacy statuses and clears the fake 0-0 of unplayed matches', async () => {
    const { rows } = await client.query<Row>(
      `SELECT "id", "status"::text AS "status", "statusShort", "homeScore", "awayScore",
              "penaltyHome", "penaltyAway"
       FROM "Match" ORDER BY "id"`,
    );

    const empty = { statusShort: null, penaltyHome: null, penaltyAway: null };
    expect(rows).toEqual([
      { id: 'finished', status: 'FINISHED', homeScore: 2, awayScore: 1, ...empty },
      { id: 'live', status: 'LIVE', homeScore: 1, awayScore: 0, ...empty },
      { id: 'scheduled', status: 'SCHEDULED', homeScore: null, awayScore: null, ...empty },
      // An unknown legacy string becomes SCHEDULED and keeps its score; the
      // next fixture sync writes the real status and score.
      { id: 'unknown', status: 'SCHEDULED', homeScore: 3, awayScore: 3, ...empty },
    ]);
  });

  it('keeps the status index and defaults new rows to SCHEDULED with no score', async () => {
    const index = await client.query(
      `SELECT 1 FROM pg_indexes WHERE tablename = 'Match' AND indexname = 'Match_status_idx'`,
    );
    expect(index.rowCount).toBe(1);

    const { rows } = await client.query<Row>(`
      INSERT INTO "Match" ("id", "leagueId", "homeTeamId", "awayTeamId", "matchDate", "updatedAt")
      VALUES ('new', 'league', 'home', 'away', now(), now())
      RETURNING "status"::text AS "status", "homeScore", "awayScore"
    `);
    expect(rows[0]).toEqual({ status: 'SCHEDULED', homeScore: null, awayScore: null });
  });

  it('rejects a status outside the enum', async () => {
    await expect(
      client.query(`UPDATE "Match" SET "status" = 'IN_PLAY' WHERE "id" = 'live'`),
    ).rejects.toThrow(/invalid input value for enum "MatchStatus"/);
  });
});
