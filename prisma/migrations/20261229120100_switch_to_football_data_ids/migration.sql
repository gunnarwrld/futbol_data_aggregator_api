-- Rows were synced from API-Football. football-data.org uses other ids, and the same
-- number can name another club there, so the old ids must not be reused.

-- Premier League, La Liga and Champions League keep their rows and get their new ids.
UPDATE "League" AS league
SET "externalId" = mapping.new_id
FROM (VALUES (39, 2021), (140, 2014), (2, 2001)) AS mapping (old_id, new_id)
WHERE league."externalId" = mapping.old_id
  AND NOT EXISTS (SELECT 1 FROM "League" AS taken WHERE taken."externalId" = mapping.new_id);

-- Teams, players and matches keep their rows but lose the link to the old provider.
UPDATE "Team" SET "externalId" = NULL WHERE "externalId" IS NOT NULL;
UPDATE "Player" SET "externalId" = NULL WHERE "externalId" IS NOT NULL;
UPDATE "Match" SET "externalId" = NULL WHERE "externalId" IS NOT NULL;
