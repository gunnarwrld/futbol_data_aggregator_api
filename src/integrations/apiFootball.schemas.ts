import { z } from 'zod';

/**
 * Runtime schemas for API-Football v3 responses.
 *
 * Upstream data is third-party and can change shape. `apiFootball.get` checks
 * each `response` item against one of these schemas and drops the item if it
 * does not match, so a renamed or null field never reaches the sync services.
 *
 * Objects are loose: unknown extra fields pass through untouched. Only the
 * fields the services read are declared, with the types they rely on.
 * The exported types in `src/types/index.ts` are inferred from these schemas.
 *
 * @see https://www.api-football.com/documentation-v3
 */

/**
 * Response wrapper shared by every endpoint. API-Football reports failures as
 * a non-empty `errors` array or object, often with HTTP 200.
 * `parameters` is an empty array when the request had no query string.
 */
export const apiFootballEnvelopeSchema = z.object({
  get: z.string(),
  parameters: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]),
  errors: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]),
  results: z.number(),
  paging: z.object({ current: z.number(), total: z.number() }),
  response: z.array(z.unknown()),
});

/** Largest value of a PostgreSQL `integer` (int4) column. */
export const INT4_MAX = 2_147_483_647;

/**
 * Upstream id stored in an int4 column. Integers only: Prisma would round a
 * fractional id and link the row to the wrong record.
 */
const idSchema = z.int().min(1).max(INT4_MAX);

/** Score, goal count or minute stored in an int4 column. */
const countSchema = z.int().min(0).max(INT4_MAX);

/**
 * League item from GET /leagues.
 * @see https://www.api-football.com/documentation-v3#tag/Leagues
 */
export const apiFootballLeagueSchema = z.looseObject({
  league: z.looseObject({
    id: idSchema,
    name: z.string(),
    type: z.string(), // "League" | "Cup"
    logo: z.string(),
  }),
  country: z.looseObject({
    name: z.string(),
    code: z.string().nullable(),
    flag: z.string().nullable(),
  }),
  seasons: z.array(
    z.looseObject({
      year: z.number(),
      start: z.string(),
      end: z.string(),
      current: z.boolean(),
    }),
  ),
});

/**
 * Team item from GET /teams.
 * @see https://www.api-football.com/documentation-v3#tag/Teams
 */
export const apiFootballTeamSchema = z.looseObject({
  team: z.looseObject({
    id: idSchema,
    name: z.string(),
    code: z.string().nullable(), // Short name, e.g. "POR"
    country: z.string(),
    founded: z.number().nullable(),
    national: z.boolean(),
    logo: z.string(),
  }),
  venue: z.looseObject({
    id: idSchema.nullable(),
    name: z.string().nullable(),
    address: z.string().nullable(),
    city: z.string().nullable(),
    capacity: z.number().nullable(),
    surface: z.string().nullable(),
    image: z.string().nullable(),
  }),
});

const fixtureTeamSchema = z.looseObject({
  id: idSchema,
  name: z.string(),
  logo: z.string(),
  winner: z.boolean().nullable(),
});

/**
 * Fixture (match) item from GET /fixtures.
 * @see https://www.api-football.com/documentation-v3#tag/Fixtures
 */
export const apiFootballFixtureSchema = z.looseObject({
  fixture: z.looseObject({
    id: idSchema,
    referee: z.string().nullable(),
    timezone: z.string(),
    // ISO 8601 with an offset. Zod also rejects impossible days such as Feb 30,
    // which `new Date()` would roll over into March.
    date: z.iso.datetime({ offset: true }),
    timestamp: z.number(),
    status: z.looseObject({
      long: z.string(), // "Match Finished", "Not Started", etc.
      short: z.string(), // "FT", "NS", "1H", "2H", "HT", "LIVE", etc.
      elapsed: z.number().nullable(),
    }),
  }),
  league: z.looseObject({
    id: idSchema,
    name: z.string(),
    country: z.string(),
    logo: z.string(),
    flag: z.string().nullable(),
    season: z.number(),
    round: z.string(),
  }),
  teams: z.looseObject({
    home: fixtureTeamSchema,
    away: fixtureTeamSchema,
  }),
  goals: z.looseObject({
    home: countSchema.nullable(),
    away: countSchema.nullable(),
  }),
  // Only the shoot-out score is read. Optional so a fixture without a score
  // block is still synced; halftime, fulltime and extratime pass through.
  score: z
    .looseObject({
      penalty: z
        .looseObject({
          home: countSchema.nullable(),
          away: countSchema.nullable(),
        })
        .optional(),
    })
    .optional(),
});

/**
 * Fixture event item from GET /fixtures/events.
 * @see https://www.api-football.com/documentation-v3#tag/Fixtures/operation/get-fixtures-events
 */
export const apiFootballFixtureEventSchema = z.looseObject({
  time: z.looseObject({
    elapsed: countSchema,
    extra: countSchema.nullable(),
  }),
  team: z.looseObject({
    id: idSchema,
    name: z.string(),
    logo: z.string(),
  }),
  player: z.looseObject({
    id: idSchema.nullable(),
    name: z.string().nullable(),
  }),
  type: z.string(), // "Goal", "Card", "subst", "Var"
  detail: z.string(), // "Normal Goal", "Yellow Card", "Red Card", "Substitution 1", etc.
  comments: z.string().nullable(),
});
