import { type SyncStatus } from '@prisma/client';
import { prisma } from '../config/database.js';
import {
  type SyncCounts,
  type SyncFailureCode,
  type SyncJobName,
} from '../services/syncFailure.js';

export type SyncErrorCode = SyncFailureCode | 'INTERNAL_ERROR';

/** One row per sync job: its last attempt, its last success and its last error. */
export const syncStatusRepository = {
  async findAll(): Promise<SyncStatus[]> {
    return prisma.syncStatus.findMany();
  },

  async clearError(job: SyncJobName): Promise<void> {
    await prisma.syncStatus.updateMany({
      where: { job, lastError: { not: null } },
      data: { lastError: null },
    });
  },

  async recordSuccess(job: SyncJobName, at: Date, { synced, errors }: SyncCounts): Promise<void> {
    const data = { lastAttemptAt: at, lastSuccessAt: at, lastError: null, synced, errors };
    await prisma.syncStatus.upsert({ where: { job }, create: { job, ...data }, update: data });
  },

  /** Leaves `lastSuccessAt` as it was: it dates the data that is still being served. */
  async recordFailure(
    job: SyncJobName,
    at: Date,
    lastError: SyncErrorCode,
    { synced, errors }: SyncCounts,
  ): Promise<void> {
    const data = { lastAttemptAt: at, lastError, synced, errors };
    await prisma.syncStatus.upsert({ where: { job }, create: { job, ...data }, update: data });
  },
};
