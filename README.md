# Fútbol Data Aggregator API

A TypeScript REST API that pulls league, team and fixture data from [API-Football](https://www.api-football.com/),
normalises it into PostgreSQL, and serves it through cached, rate-limited Express endpoints with live
score pushes over Socket.io. Background sync runs as BullMQ jobs, so several API instances never
double-spend the 100-requests-a-day free API-Football quota.

<p align="center">
  <img src="docs/img/live-api.png" alt="Terminal: curl against the live Railway API. /health returns status ok, /api/v1/leagues returns HTTP 200 with X-Cache HIT and X-RateLimit headers, and lists La Liga, Premier League and UEFA Champions League for 2026/2027" width="820" />
</p>

<p align="center">
  <a href="https://github.com/gunnarwrld/futbol_data_aggregator_api/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gunnarwrld/futbol_data_aggregator_api/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

> **Status:** live on Railway at <https://futboldataaggregatorapi-production.up.railway.app>
> (public reads only, for example [`/health`](https://futboldataaggregatorapi-production.up.railway.app/health) and
> [`/api/v1/leagues`](https://futboldataaggregatorapi-production.up.railway.app/api/v1/leagues)). It runs on API-Football's
> free plan, which only serves seasons 2022–2024, so team and fixture sync use `SYNC_SEASON=2024` and
> the fixture tables can be empty. There is no web client; this is an API.

## Highlights

- **Quota-aware sync.** Four BullMQ job schedulers (leagues daily, teams daily, fixtures every 6 hours,
  live scores every 60 seconds). Only the leagues in `SYNC_LEAGUE_IDS` are requested, live polling only
  calls upstream while a watched match is near kickoff, and a 403 or 429 stops the loop and backs off.
- **Real-time push.** `match:update`, `match:event` and `match:event:updated` go out on Socket.io (path
  `/api/v1/realtime`) to per-match and `live-matches` rooms when a score, status or event changes.
- **API keys and rate limits.** Reads are public; writes need an API key and key administration needs
  an admin key. Keys are stored as SHA-256 hashes. A Redis sliding window allows 50 requests/hour
  anonymously and 1,000 or 5,000 per key, and sets `X-RateLimit-*` headers.
- **Redis response cache** on list and detail GETs (`X-Cache: HIT`/`MISS`), invalidated on writes,
  and never storing an error envelope.
- **Survives a sleeping database.** GET and HEAD retry once when idle Railway Postgres times out, then
  return `503 DATABASE_UNAVAILABLE` with `Retry-After: 5` instead of a 500.
- **182 tests** (unit plus HTTP integration against real PostgreSQL and Redis) with coverage thresholds
  enforced in CI.

## Architecture

HTTP traffic and background sync share one Node process. `src/server.ts` starts listening before it
imports BullMQ, so a slow Redis cannot block startup.

```mermaid
flowchart LR
    client([HTTP client]) --> mw["helmet, CORS, compression, pino-http"]
    mw --> auth["API key auth"] --> rl["Redis sliding-window<br/>rate limit"] --> routes["/api/v1 routes<br/>+ Redis cache"]
    routes --> ctrl[Controllers] --> svc[Services] --> repo[Repositories] --> pg[(PostgreSQL<br/>Prisma + pg)]
    subgraph workers ["BullMQ workers (same process)"]
        jobs["sync-leagues · sync-teams<br/>sync-matches · sync-live-matches"]
    end
    redis[(Redis)] -.- rl
    redis -.- routes
    redis -.- jobs
    jobs --> af[API-Football] 
    jobs --> svc
    jobs -->|match:update / match:event| io["Socket.io<br/>/api/v1/realtime"] --> sub([subscribers])
```

| Layer | Folder | Responsibility |
|---|---|---|
| Routes | `src/routes/` | Mount `/api/v1` resources and attach cache middleware to selected GETs |
| Controllers | `src/controllers/` | Read query and body values, choose the status code, shape the JSON envelope |
| Services | `src/services/` | Business rules, not-found handling, API key hashing, API-Football sync, live-poll gate |
| Repositories | `src/repositories/` | Prisma queries only |
| Integrations | `src/integrations/apiFootball.ts` | API-Football HTTP client |
| Workers | `src/workers/index.ts` | The four BullMQ queues, started when the server boots |
| Middleware | `src/middleware/` | Auth, admin check, rate limiters, cache, error handler |
| Config | `src/config/` | Zod-validated environment, logger, Prisma, Redis, BullMQ, Socket.io |

The data model (`prisma/schema.prisma`) is `League`, `Team`, `Player`, `Match`, `MatchEvent` and `ApiKey`.
Prisma 7 uses the `pg` driver adapter; the connection string is read from `DATABASE_URL` in
`src/config/database.ts` and `prisma.config.ts`, not from `schema.prisma`.

## Tech stack

| | |
|---|---|
| Language and runtime | TypeScript 6, Node.js 22 (`.nvmrc`, `engines >=22`) |
| HTTP | Express 5, helmet, cors, compression, pino and pino-http |
| Data | PostgreSQL through Prisma 7 with `@prisma/adapter-pg` |
| Cache, rate limit, jobs | Redis via ioredis, BullMQ |
| Real time | Socket.io 4 |
| Validation | Zod (environment at startup) |
| Tests | Vitest 4, Supertest, `@vitest/coverage-v8` |
| Tooling | ESLint 10 (flat config), Prettier, Husky + Commitlint (Conventional Commits) |
| Hosting | Docker image on Railway |

## Quick start

### With Docker Compose

`docker-compose.yml` starts PostgreSQL 16, Redis 7 and the API. The container runs
`prisma migrate deploy` before the server.

```bash
git clone https://github.com/gunnarwrld/futbol_data_aggregator_api.git
cd futbol_data_aggregator_api
API_FOOTBALL_KEY=<your key> docker compose up --build
curl http://localhost:3000/health
```

### On your machine

You need Node.js 22, a PostgreSQL database and a Redis server (BullMQ needs Redis 6.2 or newer).
The API boots with the placeholder key from `.env.example`; sync jobs fail until the key is real.

```bash
npm install
cp .env.example .env        # DATABASE_URL and API_FOOTBALL_KEY are required
npm run db:generate         # does not need a database
npm run db:migrate          # the database in DATABASE_URL must already exist
npm run dev                 # API, Socket.io and BullMQ workers together
```

Then, with an empty database:

```bash
curl http://localhost:3000/health          # {"success":true,"data":{"status":"ok",...}}
curl http://localhost:3000/api/v1/leagues  # {"success":true,"data":[],"meta":{"page":1,...}}
```

For a production-style run, `npm run build && npm start`. To mint the first admin key after
migrations, run `npm run admin:create-key -- "Production admin"` (it needs `npm run build` first,
and prints the raw key once).

## Environment variables

Defined and validated in `src/config/index.ts`; the process exits before listening if a required
value is missing or invalid.

| Name | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | yes | — | PostgreSQL connection for the app and the Prisma CLI |
| `API_FOOTBALL_KEY` | yes | — | Sent as the `x-apisports-key` header |
| `API_FOOTBALL_BASE_URL` | no | `https://v3.football.api-sports.io` | API-Football base URL |
| `API_FOOTBALL_TIMEOUT_MS` | no | `10000` | Timeout per API-Football attempt, 1000–60000 ms. See [Sync schedule](#sync-schedule) for retries |
| `REDIS_URL` | no | `redis://localhost:6379` | Cache, rate limits and BullMQ |
| `SYNC_LEAGUE_IDS` | no | `39,140,2` | API-Football league ids to sync (Premier League, La Liga, Champions League). Empty syncs nothing |
| `SYNC_SEASON` | no | `2024` | Season year for team and fixture sync. The free plan serves 2022–2024 only |
| `PORT` | no | `3000` | HTTP port |
| `TRUST_PROXY_HOPS` | no | `0` | Reverse proxies (0–5) whose `X-Forwarded-For` hop Express trusts for `req.ip`, the anonymous rate-limit key. See [Behind a proxy](#behind-a-proxy) |
| `CORS_ORIGINS` | no | empty | Comma-separated browser origins allowed by CORS. Empty allows any origin. Credentials are never allowed. Also restricts the [realtime](#realtime) handshake |
| `SOCKET_MAX_CONNECTIONS` | no | `1000` | Most Socket.io connections one instance accepts. A full server refuses new connections with `SERVER_FULL`; see [Realtime](#realtime) for the response per transport |
| `NODE_ENV` | no | `development` | `development`, `production` or `test` |
| `LOG_LEVEL` | no | `info` | Pino level |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS` | no | `900000`, `100` | Only the unmounted `rateLimiter`; they do not change live limits |

### Behind a proxy

Anonymous clients are rate limited by `req.ip`. With `TRUST_PROXY_HOPS=0` Express ignores
`X-Forwarded-For` and uses the socket address. Behind a reverse proxy that address is the
proxy's, so every anonymous client shares one 50 requests/hour bucket. Set `TRUST_PROXY_HOPS`
to the number of proxies in front of the app so `req.ip` is the address the outermost proxy saw.

> **Security:** never use `true` and never set more hops than there are proxies. Express would
> then trust addresses the client wrote into `X-Forwarded-For`, so a client could spoof its IP
> and dodge the rate limit.

The Railway hop count is not verified yet (probably 1). Set it in this order:

1. Verify the trusted proxy chain on every ingress path (each public domain and any other route
   into the service). Deploy a temporary log of `req.ips` and the raw `X-Forwarded-For` header,
   send requests through each path, and count the entries the proxies append. Send some
   requests with your own `X-Forwarded-For` too: the edge either discards client-supplied
   entries or leaves them to the left of the entries it appends. Both are fine, because the app
   only trusts the rightmost `TRUST_PROXY_HOPS` entries.
2. Set `TRUST_PROXY_HOPS` to that count, and remove the temporary log.
3. After the deploy, call `/api/v1/leagues` from two networks and compare
   `X-RateLimit-Remaining`: each network should get its own count. This only confirms the
   change took effect. It cannot show the hop count is safe, because too many hops also gives
   two networks separate counts.

## API

All routes except `/health` live under `/api/v1`. List responses are
`{ success, data: [...], meta: { page, limit, total, totalPages } }`; errors are
`{ success: false, error: { message, code, statusCode } }`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/health` | none | Liveness. Not rate limited |
| `GET` | `/api/v1/leagues`, `/teams`, `/matches`, `/players` | optional key | Paginated (`page`, `limit` ≤ 100, `sortBy`, `sortOrder`) with per-resource filters. Cached 2–5 min |
| `GET` | `/api/v1/{resource}/:id` | optional key | Detail; a match includes its league, teams and events |
| `GET` | `/api/v1/matches/live` | optional key | `LIVE` or `PAUSED` matches with their latest events. Cached 30 s |
| `POST`, `PUT`, `DELETE` | `/api/v1/{resource}[/:id]` | any valid key | `401 API_KEY_REQUIRED` without a key |
| `POST`, `GET` | `/api/v1/api-keys` | admin key | Create a consumer key (also 10 requests/min per IP) or list keys |
| `PATCH` | `/api/v1/api-keys/:id/revoke` | admin key | Revoke a key |

Send a key as `x-api-key: fda_<64 hex chars>`. An unknown, revoked or expired key is a `401`, not
anonymous access; a non-admin key on key routes is `403 ADMIN_KEY_REQUIRED`.

### Match status and scores

`status` is one of the values below. Sync maps each API-Football status code onto one of them and
stores the raw code in `statusShort` (`null` on rows synced before 0.2.0, until the next sync).

| `status` | API-Football codes | Meaning |
|---|---|---|
| `SCHEDULED` | `TBD`, `NS` | Not started |
| `LIVE` | `1H`, `2H`, `ET`, `P`, `LIVE` | In play, including extra time and the shoot-out |
| `PAUSED` | `HT`, `BT`, `SUSP`, `INT` | Started, not in play right now: half-time, break before extra time, suspended, interrupted |
| `FINISHED` | `FT`, `AET`, `PEN` | Played to the end |
| `POSTPONED` | `PST` | Moved to a later date |
| `CANCELLED` | `CANC` | Will not be played |
| `ABANDONED` | `ABD` | Stopped and not completed; the score is the score when it stopped |
| `AWARDED` | `AWD`, `WO` | Result decided off the pitch (technical loss or walkover), not played |

An unknown code is logged at warn; the match keeps its stored status, or is created as `SCHEDULED`.
The code table is third-party and not re-checked against API-Football's documentation.

`homeScore` and `awayScore` are `null` until the match has a score, so a match that has not started
is not reported as 0–0. `penaltyHome` and `penaltyAway` hold the shoot-out score and are `null`
unless the match went to penalties (`statusShort` `P` or `PEN`).

`GET /api/v1/matches?status=` accepts exactly these values (upper case). Anything else is
`400 BAD_REQUEST` with `details.status`; an empty `status=` means no filter. `POST` and `PUT`
`/api/v1/matches` check the same way: `status` must be one of these values (required on `POST`,
optional on `PUT`), and `homeScore`, `awayScore`, `penaltyHome` and `penaltyAway` must be
non-negative integers or `null`. A bad value is a `400` with the field in `details`.

### Match events

A match's `events` (detail and live endpoints, and the `match:event` payload) look like this. The
detail endpoint orders them by `minute`, then `extraMinute`, so 90 comes before 90+4.

```json
{
  "id": "0b9f2d1e-6c4a-4a8e-9d3f-1f2e3d4c5b6a",
  "matchId": "3f1c2a9e-8b7d-4c6e-9a51-2d0f4e6b7c88",
  "teamId": "8a7b6c5d-4e3f-4a1b-9c8d-7e6f5a4b3c2d",
  "playerId": "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a",
  "eventType": "PENALTY_GOAL",
  "minute": 90,
  "extraMinute": 4,
  "detail": "Penalty",
  "playerName": "Pepe",
  "createdAt": "2026-05-01T16:52:10.000Z"
}
```

That event happened at 90+4. `extraMinute` is the stoppage time and is `null` outside it.
`detail` is the raw API-Football detail and `playerName` the raw player name (also set when the player
is not in our database). All three are `null` on events stored before the match event identity
migration.

`eventType` comes from the API-Football `type` and `detail`, compared case-insensitively:

| `eventType` | API-Football `type` / `detail` |
|---|---|
| `GOAL` | `Goal` / `Normal Goal`, or any other goal detail not listed here |
| `OWN_GOAL` | `Goal` / `Own Goal` |
| `PENALTY_GOAL` | `Goal` / `Penalty` (scored) |
| `MISSED_PENALTY` | `Goal` / `Missed Penalty`. Not a goal |
| `YELLOW_CARD` | `Card` / `Yellow Card` |
| `SECOND_YELLOW` | `Card` / `Second Yellow card`. The player is sent off |
| `RED_CARD` | `Card` / `Red Card` |
| `CARD` | `Card` with any other detail |
| `SUBSTITUTION` | `subst` |
| `VAR` | `Var` (for example `Goal cancelled`) |
| other | Any other type, in upper case |

The detail strings come from third-party mirrors of the API-Football v3 docs. They have not been
checked against a real response or the official documentation. An unknown goal detail is stored as
`GOAL` with the raw `detail`, so it can be remapped later.

Each event is stored once per match under a key built from the upstream team id, type, `elapsed`,
`extra` and player id (database constraint on `matchId` plus that key). The detail and the assist are
not part of the key, because API-Football often fills in the assist or corrects the detail after the
first report. When the type, detail, player or player name of a stored event changes upstream, the
row is updated in place and `match:event:updated` is sent once with the new values. A goal that VAR
cancels stays stored; the `VAR` event is stored next to it.

### Realtime

Socket.io listens on the path `/api/v1/realtime` of the API host. No API key is needed.

```javascript
import { io } from "socket.io-client";

const socket = io("https://futboldataaggregatorapi-production.up.railway.app", { path: "/api/v1/realtime" });

// Attach listeners before subscribing so no update is missed.
// Scores can be null before kickoff; status is a value from the table above.
socket.on("match:update", ({ matchId, homeScore, awayScore, status }) => { /* ... */ });
// event has the shape shown under "Match events"; eventType is a value from that table.
socket.on("match:event", (event) => { /* a new event */ });
// Same shape. A stored event whose type, detail or player changed upstream: replace it by id.
socket.on("match:event:updated", (event) => { /* ... */ });

// Either follow one match (id from GET /api/v1/matches) ...
const matchId = "3f1c2a9e-8b7d-4c6e-9a51-2d0f4e6b7c88";
const ack = await socket.timeout(5000).emitWithAck("subscribe:match", matchId); // { ok: true }

// ... or every live match:
// socket.emit("subscribe:live-matches");
```

Pick one of the two subscriptions: a socket in both rooms gets every update of that match twice.

| Client event | Payload | Effect |
|---|---|---|
| `subscribe:match` | match id (uuid string) | Join `match:<id>`: that match's `match:update`, `match:event` and `match:event:updated` |
| `unsubscribe:match` | match id (uuid string) | Leave `match:<id>` |
| `subscribe:live-matches` | none | Join `live-matches`: updates and events of every live match |
| `unsubscribe:live-matches` | none | Leave `live-matches` |

Every event takes an optional ack callback as its last argument. The ack is `{ ok: true }` or
`{ ok: false, code }`. Match ids are case-insensitive.


| Code | When |
|---|---|
| `INVALID_MATCH_ID` | The payload is not a uuid string. No room is joined or left |
| `TOO_MANY_SUBSCRIPTIONS` | The socket is already in 50 match rooms. Joining a room it is already in, or `live-matches`, does not count |
| `RATE_LIMITED` | The socket sent more than 20 events in 10 seconds. The event is dropped |

Subscribing does not check that the match exists. Limits:

- **Connections:** at most `SOCKET_MAX_CONNECTIONS` (default 1000) per instance. A full server
  refuses the handshake: HTTP 403 with `{"code":4,"message":"SERVER_FULL"}` for polling (the
  default first transport), or HTTP 400 with body `SERVER_FULL` for a WebSocket-only client.
  socket.io-client reports a `connect_error` (`xhr poll error` with `description` 403, or
  `websocket error`) and, with reconnection on, retries with backoff.
  Handshakes that arrive together can all pass that check; the server then closes the extra
  connections right after their transport opens, and the Socket.IO connect never happens. A
  polling client gets the Engine.IO open response and then HTTP 400 (`Session ID unknown`) on its
  next request; a WebSocket client sees the transport close.
- **Packet size:** 10 KB. A bigger packet closes the connection.
- **Heartbeat:** ping every 25 s; a client that does not answer within 20 s is dropped.
- **Origin:** with `CORS_ORIGINS` set, a handshake whose `Origin` header is not listed is refused
  (`403` for polling, a failed upgrade for WebSocket). Clients that send no `Origin` header (not
  browsers) are accepted. With `CORS_ORIGINS` empty, any origin is accepted.
- **Several instances:** rooms are in memory, so a client only gets the updates that its own
  instance emits. There is no Redis adapter yet.

## Sync schedule

| Queue | Schedule | Upstream calls |
|---|---|---|
| `sync-leagues` | cron `0 3 * * *` | one `GET /leagues?id=` per watched league |
| `sync-teams` | cron `0 4 * * *` | one `GET /teams?season=` per watched league already in Postgres |
| `sync-matches` | every 6 hours | one `GET /fixtures?season=` per watched league already in Postgres |
| `sync-live-matches` | every 60 seconds | usually none: only `GET /fixtures?live=39-140-2` while a watched `SCHEDULED`, `LIVE` or `PAUSED` match is between 15 minutes before kickoff and 3 hours after |

A postponed, cancelled, abandoned or awarded match never starts a live poll. Live sync sets a `LIVE`
match older than that window to `FINISHED` locally; a `PAUSED` one (for example suspended) is left for
the fixture sync. With the default three leagues, a quiet day is 18 API-Football requests. Two separate
retry limits apply:

- **Per request (API-Football client).** Each attempt times out after `API_FOOTBALL_TIMEOUT_MS`
  (10 s). HTTP 500, 502, 503, 504 and timeouts are retried at most twice, after about 1 s and then
  3 s with jitter, or after `Retry-After` capped at 10 s. A 4xx is never retried. Each retry is a real
  request against the daily quota. Live sync makes no client retries.
- **Per job (BullMQ).** League, team and fixture jobs get 3 attempts in total (backoff 5 s, then
  10 s); live sync gets 1 and waits for the next tick. BullMQ only retries an error that escapes the
  job. The batch syncs catch every API-Football error per league, and a 403 or 429 stops the loop
  without throwing, so an upstream failure does not rerun the job. Errors outside that loop do, such
  as the Postgres league lookup in team and fixture sync.

Each item in an upstream `response` is checked against the Zod schemas in
`src/integrations/apiFootball.schemas.ts`. An item that does not match is dropped and logged at warn
with the failed paths; the valid items are still synced. A malformed response envelope fails the
request. Live sync counts dropped fixtures as errors and keeps polling every tick instead of backing
off, because a dropped fixture may be a watched match.

## Tests and CI

```bash
npm run lint
npm run typecheck
npm run test:unit           # mocks Postgres, Redis and API-Football
npm run test:integration    # needs PostgreSQL and Redis, see vitest.config.ts
npm run test:coverage       # both suites with coverage thresholds, as CI runs them
```

Integration tests default to `postgresql://futbol:futbol@localhost:5432/futbol_data_test` and
`redis://127.0.0.1:6379/1`; Compose creates that test database. Coverage thresholds are 90% lines and
statements, 85% functions and 80% branches.

<p align="center">
  <img src="docs/img/tests.png" alt="Terminal: npm run test:coverage reports 38 test files and 182 tests passed, with 93.77% statements, 89.47% branches, 93.56% functions and 94.26% lines covered" width="720" />
</p>

[`ci.yml`](.github/workflows/ci.yml) runs on pushes to `main` and on pull requests: lint, typecheck and
`test:coverage` against PostgreSQL 16 and Redis 7 service containers, plus a Docker image build. A green
badge means all of that passed on `main`. Husky runs `npm test` before each commit and Commitlint on
each message.

## Project structure

```
├── prisma/                 # schema.prisma and SQL migrations
├── prisma.config.ts        # Prisma 7 CLI config, reads DATABASE_URL
├── src/
│   ├── cli/                # createAdminKey (npm run admin:create-key)
│   ├── config/             # env, logger, Prisma, Redis, BullMQ, Socket.io, sync settings
│   ├── controllers/  services/  repositories/  routes/  middleware/
│   ├── integrations/       # API-Football client
│   ├── workers/            # BullMQ schedulers and workers
│   ├── app.ts              # Express app
│   └── server.ts           # listen, Socket.io, workers, graceful shutdown
├── tests/unit/  tests/integration/
├── docker/                 # entrypoint (migrate, then start) and Postgres init
├── scripts/                # Prisma migrate exit patch, key helper
├── Dockerfile  docker-compose.yml
└── .github/workflows/ci.yml
```

## Changes

### Unreleased

Live match events (issue #22):

- A missed penalty is `MISSED_PENALTY`, no longer `GOAL`. A second yellow is `SECOND_YELLOW`, no
  longer `YELLOW_CARD`. New types `OWN_GOAL` and `PENALTY_GOAL`; see [Match events](#match-events).
- Two events of one team in the same minute (for example goals at 90+2 and 90+5) are both stored.
  They were dropped before.
- Events have new fields `extraMinute`, `detail` and `playerName`.
- New Socket.io event `match:event:updated` when a stored event is corrected upstream.

The migration adds the columns and gives every existing event a key of its own
(`legacy:<id>`), because old rows lack the upstream ids a real key is built from. If a match is
live while the migration is deployed, its earlier events are stored once more on the next live sync
tick (with the new fields) and sent again as `match:event`. Old events keep `null` in the new fields.

### 0.2.0

Breaking for API clients (issue #23):

- `status` is a fixed set of values instead of free text. New values: `PAUSED`, `POSTPONED`,
  `CANCELLED`, `ABANDONED`, `AWARDED`. Postponed matches were reported as `SCHEDULED`; cancelled,
  abandoned and awarded ones as `FINISHED`; half-time and suspended ones as `LIVE`.
- `homeScore` and `awayScore` can be `null` (also in `match:update`). Unplayed matches used to read 0–0.
- New fields `statusShort`, `penaltyHome`, `penaltyAway`.
- `/api/v1/matches/live` returns `LIVE` and `PAUSED`; `IN_PLAY` no longer exists.
- An unknown `?status=` value on `/api/v1/matches` is a `400` instead of an empty list.
- `POST`/`PUT` on `/api/v1/matches` answer a missing (`POST`) or unknown `status`, or an invalid
  score, with `400` instead of `500`.

The migration converts existing rows in place: `SCHEDULED`, `LIVE` and `FINISHED` keep their value,
any other stored string becomes `SCHEDULED`, and `SCHEDULED` rows lose their 0–0. The next fixture
sync fills in the real statuses.

## License

MIT — see [LICENSE](LICENSE).
