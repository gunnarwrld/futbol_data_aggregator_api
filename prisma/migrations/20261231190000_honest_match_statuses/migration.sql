-- Keep every existing row. The previous program still writes SCHEDULED, LIVE,
-- FINISHED and score 0 while a rolling deploy is in progress, so LIVE stays in
-- the enum and the score columns keep DEFAULT 0 after they become nullable.

CREATE TYPE "MatchStatus" AS ENUM (
  'SCHEDULED',
  'TIMED',
  'LIVE',
  'IN_PLAY',
  'PAUSED',
  'EXTRA_TIME',
  'PENALTY_SHOOTOUT',
  'SUSPENDED',
  'POSTPONED',
  'CANCELLED',
  'AWARDED',
  'FINISHED'
);

ALTER TABLE "Match"
  ALTER COLUMN "status" TYPE "MatchStatus"
  USING ("status"::"MatchStatus");

ALTER TABLE "Match" ALTER COLUMN "homeScore" DROP NOT NULL;
ALTER TABLE "Match" ALTER COLUMN "awayScore" DROP NOT NULL;

-- Unplayed rows were stored as 0-0. A finished 0-0 is a real result and stays.
-- LIVE 0-0 may already be in play, so those scores stay too.
UPDATE "Match"
SET "homeScore" = NULL, "awayScore" = NULL
WHERE "status" = 'SCHEDULED'
  AND "homeScore" = 0
  AND "awayScore" = 0;
