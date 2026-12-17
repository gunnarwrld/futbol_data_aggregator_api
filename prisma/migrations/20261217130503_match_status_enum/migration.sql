-- Issue #23: honest match statuses and nullable scores.
--
-- Hand-edited from `prisma migrate dev --create-only`. The generated version
-- dropped and re-added "status", which would lose every row's value. This one
-- converts the column in place, so it is safe to run once on a database that
-- already holds synced matches.
--
-- `prisma migrate deploy` does not wrap a migration in a transaction on its
-- own, so BEGIN/COMMIT make the file all-or-nothing: if a statement fails, no
-- half-converted table is left behind and the migration can be retried after
-- `prisma migrate resolve --rolled-back`.
BEGIN;

-- CreateEnum
CREATE TYPE "MatchStatus" AS ENUM ('SCHEDULED', 'LIVE', 'PAUSED', 'FINISHED', 'POSTPONED', 'CANCELLED', 'ABANDONED', 'AWARDED');

-- Scores are NULL until a match has one. API-Football sends null goals before
-- kickoff, and the old sync stored them as 0, so an unplayed match read 0-0.
ALTER TABLE "Match" ALTER COLUMN "homeScore" DROP NOT NULL,
ALTER COLUMN "homeScore" DROP DEFAULT,
ALTER COLUMN "awayScore" DROP NOT NULL,
ALTER COLUMN "awayScore" DROP DEFAULT;

-- Backfill: a legacy SCHEDULED row has not been played, so its 0-0 is not a
-- real score. Runs on the old text value, before the conversion below, so a
-- row with an unknown legacy status keeps whatever score it had.
UPDATE "Match" SET "homeScore" = NULL, "awayScore" = NULL WHERE "status" = 'SCHEDULED';

-- Convert the free-text status to the enum. The old sync only wrote
-- SCHEDULED, LIVE and FINISHED. Any other legacy string (e.g. a value sent
-- through POST/PUT) becomes SCHEDULED; the next fixture sync writes the
-- real status for every match API-Football still returns.
-- The "Match_status_idx" index is rebuilt by the type change.
ALTER TABLE "Match" ALTER COLUMN "status" SET DATA TYPE "MatchStatus" USING (
  CASE "status"
    WHEN 'SCHEDULED' THEN 'SCHEDULED'
    WHEN 'LIVE' THEN 'LIVE'
    WHEN 'FINISHED' THEN 'FINISHED'
    ELSE 'SCHEDULED'
  END
)::"MatchStatus";

ALTER TABLE "Match" ALTER COLUMN "status" SET DEFAULT 'SCHEDULED';

-- New columns. "statusShort" stays NULL on old rows until the next sync.
ALTER TABLE "Match" ADD COLUMN "statusShort" TEXT,
ADD COLUMN "penaltyHome" INTEGER,
ADD COLUMN "penaltyAway" INTEGER;

COMMIT;
