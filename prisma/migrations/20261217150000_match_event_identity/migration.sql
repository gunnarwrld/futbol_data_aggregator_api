-- Issue #22: live match-event identity.
--
-- Hand-edited from `prisma migrate diff`. The generated version added
-- "sourceKey" as NOT NULL straight away, which fails on a table that already
-- holds events. This one adds it nullable, backfills it, then sets NOT NULL
-- and creates the unique index.
--
-- `prisma migrate deploy` does not wrap a migration in a transaction on its
-- own, so BEGIN/COMMIT make the file all-or-nothing: if a statement fails, no
-- half-migrated table is left behind and the migration can be retried after
-- `prisma migrate resolve --rolled-back`.
BEGIN;

-- New columns. Old rows keep NULL: they were stored without these fields.
ALTER TABLE "MatchEvent" ADD COLUMN "extraMinute" INTEGER,
ADD COLUMN "detail" TEXT,
ADD COLUMN "playerName" TEXT,
ADD COLUMN "sourceKey" TEXT;

-- Backfill: old rows lack the upstream team, player and stoppage-time values
-- a real key is built from, so each gets a key of its own that the sync can
-- never produce. Events of a match that is live during the deploy are stored
-- once more under their real key on the next tick.
UPDATE "MatchEvent" SET "sourceKey" = 'legacy:' || "id";

ALTER TABLE "MatchEvent" ALTER COLUMN "sourceKey" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "MatchEvent_matchId_sourceKey_key" ON "MatchEvent"("matchId", "sourceKey");

COMMIT;
