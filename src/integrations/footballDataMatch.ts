import { z } from 'zod';

/** Statuses football-data.org sends. LIVE is not among them. */
export const PROVIDER_MATCH_STATUSES = [
  'SCHEDULED',
  'TIMED',
  'IN_PLAY',
  'PAUSED',
  'EXTRA_TIME',
  'PENALTY_SHOOTOUT',
  'SUSPENDED',
  'POSTPONED',
  'CANCELLED',
  'AWARDED',
  'FINISHED',
] as const;

export type ProviderMatchStatus = (typeof PROVIDER_MATCH_STATUSES)[number];

/** LIVE stays valid for rows written before this mapping, and for the previous program. */
export type MatchStatus = ProviderMatchStatus | 'LIVE';

const PROVIDER_STATUS_SET = new Set<string>(PROVIDER_MATCH_STATUSES);

/** Every value of `Match.status`. */
export const MATCH_STATUSES: readonly MatchStatus[] = [...PROVIDER_MATCH_STATUSES, 'LIVE'];

export function isMatchStatus(value: unknown): value is MatchStatus {
  return MATCH_STATUSES.some((status) => status === value);
}

/** Statuses that mean a watched match may need a live poll. POSTPONED is left out. */
export const LIVE_POLL_STATUSES: MatchStatus[] = [
  'LIVE',
  'IN_PLAY',
  'PAUSED',
  'EXTRA_TIME',
  'PENALTY_SHOOTOUT',
  'SUSPENDED',
  'SCHEDULED',
  'TIMED',
];

/** Statuses shown by GET /matches/live. */
export const LIVE_LIST_STATUSES: MatchStatus[] = [
  'LIVE',
  'IN_PLAY',
  'PAUSED',
  'EXTRA_TIME',
  'PENALTY_SHOOTOUT',
  'SUSPENDED',
];

/** In-play statuses that keep the live poll from backing off. */
export const IN_PLAY_STATUSES: ReadonlySet<MatchStatus> = new Set([
  'LIVE',
  'IN_PLAY',
  'PAUSED',
  'EXTRA_TIME',
  'PENALTY_SHOOTOUT',
  'SUSPENDED',
]);

/**
 * Stale rows the live job may close locally. PAUSED and SUSPENDED stay until the
 * 6-hour match sync sees the provider status.
 */
export const STALE_IN_PLAY_STATUSES: MatchStatus[] = [
  'LIVE',
  'IN_PLAY',
  'EXTRA_TIME',
  'PENALTY_SHOOTOUT',
];

/** Largest value of a PostgreSQL `integer`, the column type behind Prisma `Int`. */
const MAX_INT4 = 2_147_483_647;

/** An id that fits the `externalId` columns. */
export const externalIdSchema = z.int().min(1).max(MAX_INT4);

const goalsSchema = z.object({ home: z.int().nullable(), away: z.int().nullable() });

const matchSchema = z.object({
  id: externalIdSchema,
  utcDate: z.iso.datetime(),
  status: z.string(),
  competition: z.object({ id: externalIdSchema }).optional(),
  // The id is null while a knockout pairing is not decided.
  homeTeam: z.object({ id: externalIdSchema.nullable() }),
  awayTeam: z.object({ id: externalIdSchema.nullable() }),
  score: z.object({ fullTime: goalsSchema, penalties: goalsSchema.nullish() }),
});

export interface ProviderMatch {
  externalId: number;
  competitionId: number | undefined;
  matchDate: Date;
  status: ProviderMatchStatus;
  homeTeamId: number | null;
  awayTeamId: number | null;
  homeScore: number | null;
  awayScore: number | null;
}

/**
 * `score.fullTime` is the running score and includes shoot-out goals, so those are
 * taken off: a 1-1 draw decided on penalties is stored as 1-1. A missing score stays
 * null.
 */
function goals(fullTime: number | null, penalties: number | null | undefined): number | null {
  if (fullTime === null) return null;
  return Math.max(0, fullTime - (penalties ?? 0));
}

function isProviderStatus(status: string): status is ProviderMatchStatus {
  return PROVIDER_STATUS_SET.has(status);
}

/** Reads one match of a football-data.org list, or returns null when it is malformed. */
export function parseProviderMatch(raw: unknown): ProviderMatch | null {
  const parsed = matchSchema.safeParse(raw);
  if (!parsed.success) return null;

  const { id, competition, utcDate, status, homeTeam, awayTeam, score } = parsed.data;
  if (!isProviderStatus(status)) return null;

  return {
    externalId: id,
    competitionId: competition?.id,
    matchDate: new Date(utcDate),
    status,
    homeTeamId: homeTeam.id,
    awayTeamId: awayTeam.id,
    homeScore: goals(score.fullTime.home, score.penalties?.home),
    awayScore: goals(score.fullTime.away, score.penalties?.away),
  };
}
