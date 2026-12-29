/**
 * In-process gate for the live match poll.
 *
 * The BullMQ scheduler ticks every 5 minutes, so a match in progress is
 * refreshed at that pace. While a backoff is open, this gate skips the
 * football-data.org request and the database check: there is nothing to
 * watch, or the provider is refusing requests.
 */

/** How long a watched kickoff stays eligible after its scheduled start. */
export const LIVE_KICKOFF_LOOKBACK_MS = 3 * 60 * 60 * 1000;

/** How early before kickoff a scheduled match becomes eligible. */
export const LIVE_KICKOFF_LOOKAHEAD_MS = 15 * 60 * 1000;

/**
 * After an answer with no live match, or when no stored match is in the window.
 * Keeps an idle database asleep between checks.
 */
export const LIVE_IDLE_BACKOFF_MS = 10 * 60 * 1000;

/**
 * Watched league IDs are configured, but none of those rows exist yet
 * (empty database, or league sync has not run).
 */
export const LIVE_EMPTY_CATALOG_BACKOFF_MS = 30 * 60 * 1000;

/** football-data.org refused the request. Asking again soon would get the same answer. */
export const LIVE_UPSTREAM_BACKOFF_MS = 60 * 60 * 1000;

let nextAttemptAt = 0;

export const livePollGate = {
  shouldSkip(now = Date.now()): boolean {
    return now < nextAttemptAt;
  },

  backoff(ms: number, now = Date.now()): void {
    nextAttemptAt = now + ms;
  },

  clear(): void {
    nextAttemptAt = 0;
  },
};
