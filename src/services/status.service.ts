import { syncStatusRepository } from '../repositories/syncStatus.repository.js';
import { type SyncJobName } from './syncFailure.js';

const HOUR_MS = 60 * 60 * 1000;

/** The free plan of football-data.org asks for this credit wherever its data is shown. */
const SOURCE = {
  name: 'football-data.org',
  url: 'https://www.football-data.org',
  attribution: 'Football data provided by the Football-Data.org API',
} as const;

/**
 * How old the last success may be: two intervals of the job plus an hour.
 * The live job only runs around kickoffs, so its age says nothing.
 */
const MAX_AGE_MS: Record<SyncJobName, number | null> = {
  leagues: 49 * HOUR_MS,
  teams: 49 * HOUR_MS,
  matches: 13 * HOUR_MS,
  'live-matches': null,
};

interface JobStatus {
  job: SyncJobName;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  synced: number;
  errors: number;
  stale: boolean;
}

export interface ApiStatus {
  source: typeof SOURCE;
  upToDate: boolean;
  jobs: JobStatus[];
}

export const statusService = {
  /** Where the data comes from and when each part of it was last refreshed. */
  async getStatus(now = new Date()): Promise<ApiStatus> {
    const rows = new Map((await syncStatusRepository.findAll()).map((row) => [row.job, row]));

    const jobs = (Object.keys(MAX_AGE_MS) as SyncJobName[]).map((job): JobStatus => {
      const row = rows.get(job);
      const lastSuccessAt = row?.lastSuccessAt ?? null;
      const maxAge = MAX_AGE_MS[job];

      return {
        job,
        lastAttemptAt: row?.lastAttemptAt ?? null,
        lastSuccessAt,
        lastError: row?.lastError ?? null,
        synced: row?.synced ?? 0,
        errors: row?.errors ?? 0,
        stale:
          maxAge !== null &&
          (lastSuccessAt === null || now.getTime() - lastSuccessAt.getTime() > maxAge),
      };
    });

    return {
      source: SOURCE,
      upToDate: jobs.every((job) => !job.stale && job.lastError === null),
      jobs,
    };
  },
};
