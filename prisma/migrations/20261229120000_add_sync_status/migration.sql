-- CreateTable
CREATE TABLE "SyncStatus" (
    "job" TEXT NOT NULL,
    "lastAttemptAt" TIMESTAMP(3) NOT NULL,
    "lastSuccessAt" TIMESTAMP(3),
    "lastError" TEXT,
    "synced" INTEGER NOT NULL,
    "errors" INTEGER NOT NULL,

    CONSTRAINT "SyncStatus_pkey" PRIMARY KEY ("job")
);
