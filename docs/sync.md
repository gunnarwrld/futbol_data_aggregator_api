# Sync schedule and quota

The four BullMQ queues and their schedulers are registered in `src/workers/index.ts` when the server boots.
Workers run in the API process with concurrency 1. All data comes from
[football-data.org](https://www.football-data.org) v4 (`src/integrations/footballData.ts`).

| Queue | Schedule | Upstream calls |
|---|---|---|
| `sync-leagues` | cron `0 3 * * *` | one `GET /competitions/{id}` per id in `SYNC_LEAGUE_IDS` |
| `sync-teams` | cron `0 4 * * *` | one `GET /competitions/{id}/teams` per watched league already in Postgres |
| `sync-matches` | every 6 hours | none before teams are synced; then one `GET /competitions/{id}/matches` per watched league already in Postgres |
| `sync-live-matches` | every 5 minutes | none unless a watched match qualifies (see below); then one `GET /matches?dateFrom=&dateTo=` for all leagues |

No season is sent, so the provider answers with the current season of each competition.

**First sync.** When leagues, teams or matches have never synced, startup adds one job for each of the three,
one minute apart (`src/services/firstSync.ts`). A new database fills within minutes instead of at 03:00. If the
first sync fails, for example with a wrong key, the next start tries again.

## Quota arithmetic

The free plan allows 10 requests a minute. With the default three leagues (`2021,2014,2001`: Premier League,
La Liga, Champions League) the catalog jobs make 3 (leagues) + 3 (teams) + 4 × 3 (matches) = 18 requests a day,
and the live job makes at most one every 5 minutes. If the leagues, matches and live jobs ever start in the same
minute, that is 7 requests. These are calculations from the schedule, not measured figures, and the app does not
count requests. A retry after HTTP 500, 502, 503, 504 or a timeout is another request against the same
minute budget. Every extra league adds one request to each catalog job.

## What is stored

| Provider value | Stored as |
|---|---|
| `SCHEDULED`, `TIMED`, `IN_PLAY`, `PAUSED`, `EXTRA_TIME`, `PENALTY_SHOOTOUT`, `SUSPENDED`, `POSTPONED`, `CANCELLED`, `AWARDED`, `FINISHED` | the same status |
| an unknown status | skipped, counted in `errors` |
| `score.fullTime` minus `score.penalties` | `homeScore`, `awayScore` |
| a missing `score.fullTime` | `null` |

The provider counts shoot-out goals in `fullTime`, so a 1-1 draw decided on penalties is stored as 1-1.
Older rows may still have status `LIVE` from the previous mapping.
A knockout match is stored once both teams are known. The free plan has no goals, cards or line-ups, so the
sync does not create `MatchEvent` or `Player` rows.

## Live-poll gate

`src/services/livePollGate.ts` and `src/services/syncLiveMatches.service.ts` skip the upstream call when:

- `SYNC_LEAGUE_IDS` is empty;
- a backoff window is open;
- none of the watched leagues are stored yet (30-minute backoff);
- no watched match is `LIVE`, `IN_PLAY`, `PAUSED`, `EXTRA_TIME`, `PENALTY_SHOOTOUT`, `SUSPENDED`,
  `SCHEDULED` or `TIMED` between 15 minutes before kickoff and 3 hours after (10-minute backoff).
  A `POSTPONED` match does not qualify.

An answer with no live match also sets the 10-minute backoff, and a refusal sets a 60-minute one. A match is
closed with the final score the provider reports. A `LIVE`, `IN_PLAY`, `EXTRA_TIME` or `PENALTY_SHOOTOUT`
row whose kickoff is older than 3 hours is marked `FINISHED` locally, so it cannot keep triggering requests.
A `PAUSED` or `SUSPENDED` row is left for the 6-hour match sync.

## Errors and retries

A sync that did not get its data fails its job and is recorded in the `SyncStatus` table, which
`GET /api/v1/status` shows. Data stored by earlier syncs stays available.

| `lastError` | Meaning | Retries |
|---|---|---|
| `PROVIDER_REFUSED` | HTTP 400 (how the provider answers an invalid key), 401, 403 or 429 | none; the next scheduled run asks again |
| `PROVIDER_ERROR` | Any other failed request: HTTP 5xx, a timeout after 15 seconds, an unexpected body | the client retries 500, 502, 503, 504 and timeouts at most twice, then the job may retry |
| `NOTHING_STORED` | The provider answered, but no row could be stored | the same |
| `INTERNAL_ERROR` | Anything else, for example the database was down | the same |

A refusal stops the loop over leagues. After any other failure the loop goes on with the next league, and the
job still fails at the end. A malformed team or match is logged, counted in `errors` and skipped; the rest of
the league still syncs. The live job has one attempt and waits for the next tick.

## Tests

`tests/unit/syncQuota.test.ts` covers the configured-ids-only requests, the empty-config paths, the stop on
a refusal, the live skips, the stale `LIVE` cleanup and the backoffs. `tests/unit/syncJob.test.ts`,
`tests/unit/firstSync.test.ts` and `tests/integration/status.test.ts` cover the recorded result and the first
sync. No test checks the cron timing itself, runs several instances or calls the real provider.
