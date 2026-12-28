# Sync schedule and quota

The four BullMQ queues and their schedulers are registered in `src/workers/index.ts` when the server boots.
Workers run in the API process with concurrency 1.

| Queue | Schedule | Upstream calls |
|---|---|---|
| `sync-leagues` | cron `0 3 * * *` | one `GET /leagues?id=` per league in `SYNC_LEAGUE_IDS` |
| `sync-teams` | cron `0 4 * * *` | one `GET /teams?season=` per watched league already in Postgres |
| `sync-matches` | every 6 hours | one `GET /fixtures?season=` per watched league already in Postgres |
| `sync-live-matches` | every 60 seconds | none unless a watched match qualifies (see below); then `GET /fixtures?live=39-140-2` plus one `GET /fixtures/events?fixture=` per tracked live fixture |

Team and fixture sync use `SYNC_SEASON` (default `2024`), because the free plan serves 2022–2024 only.

## Quota arithmetic

With the default three leagues (`39,140,2`: Premier League, La Liga, Champions League) and nothing live,
a day costs 3 (leagues) + 3 (teams) + 4 × 3 (fixtures) = 18 requests. This is a calculation from the
schedule, not a measured figure. With one tracked match live, the live job can make 2 requests a minute. The free plan's 100 requests a day is noted in a comment in
`src/integrations/apiFootball.ts`; the app does not count requests.

## Live-poll gate

`src/services/livePollGate.ts` and `src/services/syncLiveMatches.service.ts` skip the upstream call when:

- `SYNC_LEAGUE_IDS` is empty;
- a backoff window is open;
- none of the watched leagues are stored yet (30-minute backoff);
- no watched match is `LIVE` or `SCHEDULED` between 15 minutes before kickoff and 3 hours after
  (10-minute backoff).

An empty live response also sets the 10-minute backoff. A 403 or 429 from API-Football sets a 60-minute
backoff. A `LIVE` row whose kickoff is older than 3 hours is marked `FINISHED` locally, so it cannot keep
triggering requests.

## Errors and retries

Leagues, teams and fixtures stop their per-league loop on a 403 or 429. A fixture without a valid id, date,
status or team ids is logged, counted as an error and skipped; the rest of the league still syncs. Queue jobs run at
most three times (`attempts: 3`), with an exponential backoff that starts at 5 seconds. The live job has
`attempts: 1` and waits for the next tick.

## Tests

`tests/unit/syncQuota.test.ts` covers the configured-ids-only requests, the empty-config paths, the stop on
403, `SYNC_SEASON`, the live skips, the stale `LIVE` cleanup and the backoffs. No test checks the cron
timing itself or runs several instances.
