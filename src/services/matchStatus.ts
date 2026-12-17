import { MatchStatus } from '@prisma/client';
import { logger } from '../config/logger.js';

/**
 * API-Football fixture status short code → our `MatchStatus`.
 *
 * Shared by the 6-hour fixture sync and the live sync so both write the same
 * status for the same code. The raw code is stored separately in
 * `Match.statusShort`.
 *
 * - `PAUSED` is a match that has started and is not being played right now
 *   (half-time, break before extra time, suspended, interrupted). It may
 *   resume, so the live sync never finishes it locally.
 * - `POSTPONED`, `CANCELLED`, `ABANDONED` and `AWARDED` are kept apart from
 *   `FINISHED` so an abandoned or awarded match is never read as a played
 *   result, and a postponed one never triggers a live poll.
 *
 * @see https://www.api-football.com/documentation-v3#tag/Fixtures
 */
export const MATCH_STATUS_BY_SHORT_CODE: Readonly<Record<string, MatchStatus>> = {
  // Not started
  TBD: MatchStatus.SCHEDULED,
  NS: MatchStatus.SCHEDULED,
  // In play
  '1H': MatchStatus.LIVE,
  '2H': MatchStatus.LIVE,
  ET: MatchStatus.LIVE,
  P: MatchStatus.LIVE,
  LIVE: MatchStatus.LIVE,
  // Started, not in play right now
  HT: MatchStatus.PAUSED,
  BT: MatchStatus.PAUSED,
  SUSP: MatchStatus.PAUSED,
  INT: MatchStatus.PAUSED,
  // Played to the end
  FT: MatchStatus.FINISHED,
  AET: MatchStatus.FINISHED,
  PEN: MatchStatus.FINISHED,
  // Not played, or not decided on the pitch
  PST: MatchStatus.POSTPONED,
  CANC: MatchStatus.CANCELLED,
  ABD: MatchStatus.ABANDONED,
  AWD: MatchStatus.AWARDED,
  WO: MatchStatus.AWARDED,
};

/**
 * Creates the status mapper for one sync run.
 *
 * The mapper returns `null` for a code that is not in the table. Callers keep
 * the stored status on update and use `SCHEDULED` on create; guessing would
 * risk marking a match finished or live when it is not. Each unknown code is
 * logged at warn once per mapper, so a new upstream code shows up in the logs
 * once per sync run instead of once per fixture.
 */
export function createMatchStatusMapper(): (shortCode: string) => MatchStatus | null {
  const warned = new Set<string>();

  return (shortCode) => {
    // hasOwn: "constructor" and other prototype keys are not status codes.
    const status = Object.hasOwn(MATCH_STATUS_BY_SHORT_CODE, shortCode)
      ? MATCH_STATUS_BY_SHORT_CODE[shortCode]
      : undefined;

    if (status) return status;

    if (!warned.has(shortCode)) {
      warned.add(shortCode);
      logger.warn(
        { statusShort: shortCode },
        'Unknown API-Football fixture status code — keeping the stored match status',
      );
    }

    return null;
  };
}
