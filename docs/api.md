# API reference

All routes except `/health` live under `/api/v1`. List responses are
`{ success, data: [...], meta: { page, limit, total, totalPages } }`; errors are
`{ success: false, error: { message, code, statusCode } }`.

## Routes

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/health` | none | Liveness. Not authenticated or rate limited |
| `GET` | `/api/v1/leagues`, `/teams`, `/matches`, `/players` | optional key | Paginated: `page`, `limit` (default 20, max 100), `sortBy`, `sortOrder` |
| `GET` | `/api/v1/{resource}/:id` | optional key | Detail; a match includes its league, teams and events |
| `GET` | `/api/v1/matches/live` | optional key | Matches with status `LIVE`, `IN_PLAY` or `PAUSED` |
| `POST` | `/api/v1/{resource}` | any valid key | Create |
| `PUT`, `DELETE` | `/api/v1/{resource}/:id` | any valid key | Update, delete |
| `POST` | `/api/v1/api-keys` | admin key | Create a key; also limited to 10 requests a minute per IP |
| `GET` | `/api/v1/api-keys` | admin key | List keys without hashes |
| `PATCH` | `/api/v1/api-keys/:id/revoke` | admin key | Revoke a key |

List filters: leagues `country`, `season`; teams `name`; matches `leagueId`, `teamId`, `status`,
`startDate`, `endDate`; players `teamId`, `position`.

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

## Cache

| Route | TTL |
|---|---|
| leagues, teams, players list | 5 min |
| leagues, teams, players detail | 10 min |
| matches list | 2 min |
| match detail | 60 s |
| `/matches/live` | 30 s |

Responses carry `X-Cache: HIT` or `MISS`. Only 2xx success bodies are stored. If Redis fails, requests are
served without the cache.

- **Keys.** A key holds the resource's version, the path and the sorted query, so parameter order does not
  matter. Query names the route does not use are left out, and `page` and `limit` lose leading zeros.
- **Invalidation.** Writes through the API and the sync jobs give the resource a new random version, so older
  entries are no longer read.
- **Refills.** A response is stored only if the version read before the query is still current. A Lua script
  checks the version and writes in one Redis command, so a slow read cannot store a stale body.

## Real time

Socket.io listens on path `/api/v1/realtime` (any origin is allowed).

| Client emits | Effect |
|---|---|
| `subscribe:match` (match id) / `unsubscribe:match` | join or leave room `match:<id>` |
| `subscribe:live-matches` / `unsubscribe:live-matches` | join or leave room `live-matches` |

The live sync job emits to both rooms:

- `match:update` with `{ matchId, homeScore, awayScore, status }` when the score or live status changes;
- `match:event` with the new `MatchEvent` row (`GOAL`, `YELLOW_CARD`, `RED_CARD`, `CARD`, `SUBSTITUTION`, `VAR`).

```javascript
import { io } from "socket.io-client";

const socket = io("http://localhost:3000", { path: "/api/v1/realtime" });
socket.emit("subscribe:live-matches");
socket.on("match:update", ({ matchId, homeScore, awayScore, status }) => { /* ... */ });
socket.on("match:event", (event) => { /* ... */ });
```

## Database outages

Resource GET and HEAD handlers retry once, after 2 seconds, when Postgres or Prisma reports a transient
connection error. A second failure returns `503 DATABASE_UNAVAILABLE` with `Retry-After: 5`. Writes are never
retried. The API-key routes don't use this retry.
