import { type Request, type Response, type NextFunction } from 'express';
import { type z } from 'zod';
import {
  type apiFootballEnvelopeSchema,
  type apiFootballFixtureEventSchema,
  type apiFootballFixtureSchema,
  type apiFootballLeagueSchema,
  type apiFootballTeamSchema,
} from '../integrations/apiFootball.schemas.js';

/* ── API Response Types ──────────────────────────────────── */

/**
 * Standardized success response envelope.
 */
export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
  meta?: PaginationMeta;
}

/**
 * Standardized error response envelope.
 */
export interface ApiErrorResponse {
  success: false;
  error: {
    message: string;
    code: string;
    statusCode: number;
    details?: unknown;
  };
}

/**
 * Pagination metadata returned in list endpoints.
 */
export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

/* ── Pagination Query ────────────────────────────────────── */

/**
 * Standard pagination query parameters.
 */
export interface PaginationQuery {
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

/* ── Express Augmentation ────────────────────────────────── */

/**
 * Typed async request handler to pair with catchAsync utility.
 */
export type AsyncRequestHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => Promise<void>;

/* ── Service Layer Types ─────────────────────────────────── */

/**
 * Base pagination input for service and repository layers.
 */
export interface PaginationOptions {
  page: number;
  limit: number;
  sortBy: string;
  sortOrder: 'asc' | 'desc';
}

/**
 * Paginated result from repository/service layer.
 */
export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/* ── API-Football Types ──────────────────────────────────── */

/*
 * Inferred from the Zod schemas in `src/integrations/apiFootball.schemas.ts`,
 * which `apiFootball.get` checks at runtime, so the types cannot drift from
 * what is validated. Objects are loose: extra upstream fields are typed
 * `unknown`.
 */

/**
 * Generic API-Football response wrapper.
 */
export interface ApiFootballResponse<T> extends Omit<
  z.infer<typeof apiFootballEnvelopeSchema>,
  'response'
> {
  response: T[];
  /** Items `apiFootball.get` dropped because they failed the item schema. */
  dropped?: number;
}

/* ── API-Football Domain Types ──────────────────────────── */

/**
 * League response from GET /leagues.
 * @see https://www.api-football.com/documentation-v3#tag/Leagues
 */
export type ApiFootballLeague = z.infer<typeof apiFootballLeagueSchema>;

/**
 * Team response from GET /teams.
 * @see https://www.api-football.com/documentation-v3#tag/Teams
 */
export type ApiFootballTeam = z.infer<typeof apiFootballTeamSchema>;

/**
 * Fixture (match) response from GET /fixtures.
 * @see https://www.api-football.com/documentation-v3#tag/Fixtures
 */
export type ApiFootballFixture = z.infer<typeof apiFootballFixtureSchema>;

/**
 * Fixture event response from GET /fixtures/events.
 * @see https://www.api-football.com/documentation-v3#tag/Fixtures/operation/get-fixtures-events
 */
export type ApiFootballFixtureEvent = z.infer<typeof apiFootballFixtureEventSchema>;
