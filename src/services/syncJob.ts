import { UnrecoverableError } from 'bullmq';
import { logger } from '../config/logger.js';
import { syncStatusRepository } from '../repositories/syncStatus.repository.js';
import { SyncFailedError, type SyncJobName, type SyncResult } from './syncFailure.js';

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
export async function runSyncJob(job: SyncJobName, sync: () => Promise<SyncResult>): Promise<void> {
  let result: SyncResult;

  try {
    result = await sync();
  } catch (err) {
    const failure = err instanceof SyncFailedError ? err : null;
    const counts = { synced: failure?.synced ?? 0, errors: failure?.errors ?? 0 };
    const code = failure?.code ?? 'INTERNAL_ERROR';

    await record(job, () => syncStatusRepository.recordFailure(job, new Date(), code, counts));

    if (failure?.code === 'PROVIDER_REFUSED') throw new UnrecoverableError(failure.message);
    throw err;
  }

  if (result.skipped) return;

  const { synced, errors } = result;
  await record(job, () => syncStatusRepository.recordSuccess(job, new Date(), { synced, errors }));
}
