import { isFootballDataRefusal } from '../integrations/footballData.js';

export type SyncJobName = 'leagues' | 'teams' | 'matches' | 'live-matches';

export interface SyncCounts {
  synced: number;
  errors: number;
}

/** `skipped` means there was nothing to do, so no request was made. */
export interface SyncResult extends SyncCounts {
  skipped: boolean;
  databaseChecked?: boolean;
}

export const SKIPPED_SYNC: Readonly<SyncResult> = { synced: 0, errors: 0, skipped: true };

export type SyncFailureCode = 'PROVIDER_REFUSED' | 'PROVIDER_ERROR' | 'NOTHING_STORED';

/** A sync that ended without the data it was asked for. The BullMQ job must fail with it. */
export class SyncFailedError extends Error {
  readonly code: SyncFailureCode;
  readonly synced: number;
  readonly errors: number;

  constructor(job: SyncJobName, code: SyncFailureCode, counts: SyncCounts, cause?: unknown) {
    const reason = cause instanceof Error ? `: ${cause.message}` : '';
    super(`Sync of ${job} failed (${code})${reason}`, { cause });
    this.name = 'SyncFailedError';
    this.code = code;
    this.synced = counts.synced;
    this.errors = counts.errors;
  }
}

export function providerFailureCode(err: unknown): SyncFailureCode {
  return isFootballDataRefusal(err) ? 'PROVIDER_REFUSED' : 'PROVIDER_ERROR';
}

/**
 * Ends a sync over several leagues. `requestError` is the last failed request, if any.
 *
 * What could be stored stays stored, but the sync only counts as successful when
 * every league answered and at least one row was written.
 */
export function finishSync(
  job: SyncJobName,
  counts: SyncCounts,
  requestError: unknown,
): SyncResult {
  if (requestError !== undefined) {
    throw new SyncFailedError(job, providerFailureCode(requestError), counts, requestError);
  }
  if (counts.synced === 0) {
    throw new SyncFailedError(job, 'NOTHING_STORED', counts);
  }

  return { ...counts, skipped: false };
}
