# API reference

All routes except `/health` live under `/api/v1`. List responses are
`{ success, data: [...], meta: { page, limit, total, totalPages } }`; errors are
`{ success: false, error: { message, code, statusCode } }`.

## Routes

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/health` | none | Liveness. Not authenticated or rate limited |
| `GET` | `/metrics` | `METRICS_TOKEN` bearer | Prometheus text. 404 when the token is unset; 401 without a matching bearer |
| `GET` | `/api/v1/status` | optional key | Data source and the last result of each sync job. Not cached |
| `GET` | `/api/v1/leagues`, `/teams`, `/matches`, `/players` | optional key | Paginated: `page`, `limit` (default 20, max 100), `sortBy`, `sortOrder` |
| `GET` | `/api/v1/{resource}/:id` | optional key | Detail; a match includes its league, teams and events |
| `GET` | `/api/v1/matches/live` | optional key | Matches with status `LIVE`, `IN_PLAY`, `PAUSED`, `EXTRA_TIME`, `PENALTY_SHOOTOUT` or `SUSPENDED` |
| `POST` | `/api/v1/{resource}` | any valid key | Create |
| `PUT`, `DELETE` | `/api/v1/{resource}/:id` | any valid key | Update, delete |
| `POST` | `/api/v1/api-keys` | admin key | Create a key; also limited to 10 requests a minute per IP |
| `GET` | `/api/v1/api-keys` | admin key | List keys without hashes |
| `PATCH` | `/api/v1/api-keys/:id/revoke` | admin key | Revoke a key |

List filters: leagues `country`, `season`; teams `name`; matches `leagueId`, `teamId`, `status`,
`startDate`, `endDate`; players `teamId`, `position`. Rows with the same `sortBy` value are ordered by `id`, so
the order is the same on every page.

Deleting a league that has matches, a team that has players, matches or events, or a match that has events
answers `400` with the code `FOREIGN_KEY_ERROR`; delete those rows first.

Match `status` is one of `SCHEDULED`, `TIMED`, `LIVE`, `IN_PLAY`, `PAUSED`, `EXTRA_TIME`,
`PENALTY_SHOOTOUT`, `SUSPENDED`, `POSTPONED`, `CANCELLED`, `AWARDED`, `FINISHED`. `LIVE` remains for
older rows. Any other value answers `400`, both as a filter and when a match is written. `homeScore` and
`awayScore` are `null` when the match has no score yet.

## Data status

`GET /api/v1/status` tells where the data comes from and how fresh it is:

```json
{
  "success": true,
  "data": {
    "source": {
      "name": "football-data.org",
      "url": "https://www.football-data.org",
      "attribution": "Football data provided by the Football-Data.org API"
    },
    "upToDate": false,
    "jobs": [
      {
        "job": "leagues",
        "lastAttemptAt": "2026-12-29T03:00:01.000Z",
        "lastSuccessAt": "2026-12-28T03:00:01.000Z",
        "lastError": "PROVIDER_REFUSED",
        "synced": 0,
        "errors": 1,
        "stale": false
      }
    ]
  }
}
```

There is one entry each for `leagues`, `teams`, `matches` and `live-matches`; the example shows one.
`lastSuccessAt` dates the data being served, and `synced` and `errors` count the last attempt. A job is `stale`
when it has not succeeded for two of its intervals plus an hour. `live-matches` is never stale, because it only
runs around kickoffs. `upToDate` is false when any job is stale or its last attempt failed. The `lastError`
codes are listed in [sync.md](sync.md#errors-and-retries).

## API keys

Send a key as `x-api-key: fda_<64 hex chars>`. Only the SHA-256 hash and a 12-character prefix are stored.

- No key on a write: `401 API_KEY_REQUIRED`.
- An unknown, revoked or expired key: `401 INVALID_API_KEY`, even on a public read.
- A non-admin key on key routes: `403 ADMIN_KEY_REQUIRED`.

`POST /api/v1/api-keys` accepts `name`, `tier` (`standard` or `premium`), `rateLimit` and `expiresAt`.
The raw key is returned once.

## Rate limits

`src/middleware/slidingWindowRateLimiter.ts` keeps a one-hour sliding window per identity in a Redis sorted set.

| Identity | Limit per hour |
|---|---|
| No key (by IP) | 50 |
| `standard` key | 1,000 (default) |
| `premium` key | 5,000 |
| Key with an explicit `rateLimit` | that number |

Every limited response sets `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. A 429
adds `Retry-After` and code `RATE_LIMIT_EXCEEDED`. A rejected request is removed from the window. If Redis
fails, the limiter lets the request through. `RATE_LIMIT_WINDOW_MS` and `RATE_LIMIT_MAX_REQUESTS` only
configure an unmounted `express-rate-limit` limiter and do not change these limits.

Anonymous clients are keyed by `req.ip`. `TRUST_PROXY_HOPS` (0 to 5, default 0) is the Express hop count.
With `0`, `X-Forwarded-For` is ignored. With `1`, only the last hop counts. Do not set trust proxy to
`true`: a client could spoof the header and take a new bucket.

## Cache

| Route | TTL |
|---|---|
| leagues, teams, players list | 5 min |
| leagues, teams, players detail | 10 min |
| matches list | 2 min |
| match detail | 60 s |
| `/matches/live` | 30 s |

Responses carry `X-Cache: HIT`, `MISS` or `BYPASS`. Only 2xx success bodies are stored. If Redis fails, requests are
served without the cache.

- **Keys.** A key holds the resource's version, the path and the sorted query, so parameter order does not
  matter. Query names the route does not use are left out, and `page` and `limit` lose leading zeros.
- **Invalidation.** Writes through the API and the sync jobs give the resource a new random version, so older
  entries are no longer read.
- **Refills.** A response is stored only if the version read before the query is still current. A Lua script
  checks the version and writes in one Redis command, so a slow read cannot store a stale body.

## Real time

Socket.io listens on path `/api/v1/realtime` (any origin by default, configurable via `CORS_ORIGINS`).

| Client emits | Effect |
|---|---|
| `subscribe:match` (match id) / `unsubscribe:match` | join or leave room `match:<id>` |
| `subscribe:live-matches` / `unsubscribe:live-matches` | join or leave room `live-matches` |

A match id must be a UUID. Each socket may join 50 match rooms and send 20 of these events per 10 seconds.
An optional callback receives `{ ok: true }`, or `{ ok: false, code }` with `INVALID_MATCH_ID`,
`TOO_MANY_SUBSCRIPTIONS` or `RATE_LIMITED`. An address may hold 100 connections; the next one gets the
connection error `TOO_MANY_CONNECTIONS`.

The live sync job emits `match:update` with `{ matchId, homeScore, awayScore, status }` to both rooms when the
score or status of a match changes, including when it finishes. `homeScore` and `awayScore` may be `null`.
The job runs every 5 minutes and the provider's free plan delays scores, so this follows a match but is not a
real-time feed. Goals and cards are not sent: the free plan does not include them.

```javascript
import { io } from "socket.io-client";

const socket = io("http://localhost:3000", { path: "/api/v1/realtime" });
socket.emit("subscribe:live-matches");
socket.on("match:update", ({ matchId, homeScore, awayScore, status }) => { /* ... */ });
```

## Database outages

Resource GET and HEAD handlers retry once, after 2 seconds, when Postgres or Prisma reports a transient
connection error. A second failure returns `503 DATABASE_UNAVAILABLE` with `Retry-After: 5`. Writes are never
retried. The API-key routes don't use this retry.
A request with an API key that cannot be looked up during an outage gets the same 503, on reads too.

## Request bodies

JSON and form bodies may hold 16 KiB. A larger one gets `413 PAYLOAD_TOO_LARGE`, and malformed JSON gets
`400 BAD_REQUEST`. Both count against the rate limit.
