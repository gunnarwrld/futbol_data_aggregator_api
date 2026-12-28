-- CreateIndex
CREATE INDEX "Match_leagueId_matchDate_idx" ON "Match"("leagueId", "matchDate");

-- CreateIndex
CREATE INDEX "MatchEvent_teamId_idx" ON "MatchEvent"("teamId");
