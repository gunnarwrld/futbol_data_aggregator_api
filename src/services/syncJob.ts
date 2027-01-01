import { UnrecoverableError } from 'bullmq';
import { DATABASE_RETRY_DELAY_MS } from '../utils/catchAsync.js';
import { isTransientDatabaseError } from '../utils/databaseErrors.js';
import { logger } from '../config/logger.js';
import { observeSyncJob } from '../config/metrics.js';
import { syncStatusRepository } from '../repositories/syncStatus.repository.js';
import { SyncFailedError, type SyncJobName, type SyncResult } from './syncFailure.js';

type Sync = () => Promise<SyncResult>;
export type SetRetry = (resume: Sync) => void;

async function retryDatabase<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (err) {
    if (err instanceof SyncFailedError || !isTransientDatabaseError(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, DATABASE_RETRY_DELAY_MS));
    return attempt();
  }
}

/** A status that cannot be written must not change the outcome of the sync itself. */
async function record(job: SyncJobName, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (err) {
    logger.error({ err, job }, 'Could not store the sync status');
  }
}

/**
 * Runs one sync as a BullMQ job and stores how it ended for `GET /api/v1/status`.
 *
 * A failed sync always fails the job. When the provider refused the request, BullMQ is
 * told not to retry: the next scheduled run asks again.
 */
export async function runSyncJob(
  job: SyncJobName,
  sync: (setRetry: SetRetry) => Promise<SyncResult>,
): Promise<void> {
  let result: SyncResult;
  const started = process.hrtime.bigint();

  try {
    // Only the live schedule has a single BullMQ attempt.
    let attempt: Sync = () =>
      sync((resume) => {
        attempt = resume;
      });
    result = job === 'live-matches' ? await retryDatabase(() => attempt()) : await attempt();
  } catch (err) {
    observeSyncJob(job, 'failed', Number(process.hrtime.bigint() - started) / 1e9);
    const failure = err instanceof SyncFailedError ? err : null;
    const counts = { synced: failure?.synced ?? 0, errors: failure?.errors ?? 0 };
    const code = failure?.code ?? 'INTERNAL_ERROR';

    const at = new Date();
    await record(job, () =>
      retryDatabase(() => syncStatusRepository.recordFailure(job, at, code, counts)),
    );

    if (failure?.code === 'PROVIDER_REFUSED') throw new UnrecoverableError(failure.message);
    throw err;
  }

  if (result.skipped) {
    if (result.databaseChecked) await record(job, () => syncStatusRepository.clearError(job));
    observeSyncJob(job, 'skipped', Number(process.hrtime.bigint() - started) / 1e9);
    return;
  }

  observeSyncJob(job, 'success', Number(process.hrtime.bigint() - started) / 1e9);

  const { synced, errors } = result;
  await record(job, () => syncStatusRepository.recordSuccess(job, new Date(), { synced, errors }));
}
