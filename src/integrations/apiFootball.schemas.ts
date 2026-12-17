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
  get: z.string().optional(),
  parameters: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
  errors: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]),
  results: z.number(),
  paging: z.object({ current: z.number(), total: z.number() }).optional(),
  response: z.array(z.unknown()),
});

/**
 * League item from GET /leagues.
 * @see https://www.api-football.com/documentation-v3#tag/Leagues
 */
export const apiFootballLeagueSchema = z.looseObject({
  league: z.looseObject({
    id: z.number(),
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
    id: z.number(),
    name: z.string(),
    code: z.string().nullable(), // Short name, e.g. "POR"
    country: z.string(),
    founded: z.number().nullable(),
    national: z.boolean(),
    logo: z.string(),
  }),
  venue: z.looseObject({
    id: z.number().nullable(),
    name: z.string().nullable(),
    address: z.string().nullable(),
    city: z.string().nullable(),
    capacity: z.number().nullable(),
    surface: z.string().nullable(),
    image: z.string().nullable(),
  }),
});

const fixtureTeamSchema = z.looseObject({
  id: z.number(),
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
    id: z.number(),
    referee: z.string().nullable(),
    timezone: z.string(),
    date: z.string(), // ISO 8601
    timestamp: z.number(),
    status: z.looseObject({
      long: z.string(), // "Match Finished", "Not Started", etc.
      short: z.string(), // "FT", "NS", "1H", "2H", "HT", "LIVE", etc.
      elapsed: z.number().nullable(),
    }),
  }),
  league: z.looseObject({
    id: z.number(),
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
    home: z.number().nullable(),
    away: z.number().nullable(),
  }),
});

/**
 * Fixture event item from GET /fixtures/events.
 * @see https://www.api-football.com/documentation-v3#tag/Fixtures/operation/get-fixtures-events
 */
export const apiFootballFixtureEventSchema = z.looseObject({
  time: z.looseObject({
    elapsed: z.number(),
    extra: z.number().nullable(),
  }),
  team: z.looseObject({
    id: z.number(),
    name: z.string(),
    logo: z.string(),
  }),
  player: z.looseObject({
    id: z.number().nullable(),
    name: z.string().nullable(),
  }),
  type: z.string(), // "Goal", "Card", "subst", "Var"
  detail: z.string(), // "Normal Goal", "Yellow Card", "Red Card", "Substitution 1", etc.
  comments: z.string().nullable(),
});
