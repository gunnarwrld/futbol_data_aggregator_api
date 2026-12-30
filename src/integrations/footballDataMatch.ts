import { z } from 'zod';

export type MatchStatus = 'SCHEDULED' | 'LIVE' | 'FINISHED';

/** football-data.org match status to the three statuses stored in `Match.status`. */
const STATUS_MAP: Partial<Record<string, MatchStatus>> = {
  SCHEDULED: 'SCHEDULED',
  TIMED: 'SCHEDULED',
  POSTPONED: 'SCHEDULED',
  IN_PLAY: 'LIVE',
  PAUSED: 'LIVE',
  EXTRA_TIME: 'LIVE',
  PENALTY_SHOOTOUT: 'LIVE',
  SUSPENDED: 'LIVE',
  FINISHED: 'FINISHED',
  AWARDED: 'FINISHED',
  CANCELLED: 'FINISHED',
};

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
  status: MatchStatus;
  homeTeamId: number | null;
  awayTeamId: number | null;
  homeScore: number;
  awayScore: number;
}

/**
 * `score.fullTime` is the running score and includes shoot-out goals, so those are
 * taken off: a 1-1 draw decided on penalties is stored as 1-1.
 */
function goals(fullTime: number | null, penalties: number | null | undefined): number {
  return Math.max(0, (fullTime ?? 0) - (penalties ?? 0));
}

/** Reads one match of a football-data.org list, or returns null when it is malformed. */
export function parseProviderMatch(raw: unknown): ProviderMatch | null {
  const parsed = matchSchema.safeParse(raw);
  if (!parsed.success) return null;

  const { id, competition, utcDate, status, homeTeam, awayTeam, score } = parsed.data;

  return {
    externalId: id,
    competitionId: competition?.id,
    matchDate: new Date(utcDate),
    status: STATUS_MAP[status] ?? 'SCHEDULED',
    homeTeamId: homeTeam.id,
    awayTeamId: awayTeam.id,
    homeScore: goals(score.fullTime.home, score.penalties?.home),
    awayScore: goals(score.fullTime.away, score.penalties?.away),
  };
}
