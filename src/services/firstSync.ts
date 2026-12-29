import { type Queue } from 'bullmq';
import { syncStatusRepository } from '../repositories/syncStatus.repository.js';

type CatalogQueues = Record<'leagues' | 'teams' | 'matches', Pick<Queue, 'add'>>;

/** Teams need the leagues, and matches need the teams, so each one starts a minute later. */
const STEPS = [
  { job: 'leagues', delay: 0 },
  { job: 'teams', delay: 60_000 },
  { job: 'matches', delay: 120_000 },
] as const;

/**
 * Fills a database that never synced right after startup, instead of at 03:00.
 *
 * The job ids are fixed, so a restart or a second instance does not add them again
 * while they wait. BullMQ forgets them when they end: after a failure, for example
 * with a wrong key, the next start tries again.
 *
 * @returns Whether the jobs were added.
 */
export async function enqueueFirstSync(queues: CatalogQueues): Promise<boolean> {
  const rows = await syncStatusRepository.findAll();
  const succeeded = new Set(rows.filter((row) => row.lastSuccessAt).map((row) => row.job));

  if (STEPS.every(({ job }) => succeeded.has(job))) return false;

  for (const { job, delay } of STEPS) {
    await queues[job].add(
      `sync-${job}`,
      {},
      { jobId: `first-sync-${job}`, delay, removeOnComplete: true, removeOnFail: true },
    );
  }

  return true;
}
