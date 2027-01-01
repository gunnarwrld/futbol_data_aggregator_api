# Fútbol Data Aggregator API

A TypeScript REST API that pulls league, team and match data from [football-data.org](https://www.football-data.org),
stores it in PostgreSQL, and serves it through cached, rate-limited Express endpoints. Background sync runs
as BullMQ jobs, and score changes are pushed to subscribers over Socket.io.

Football data provided by the Football-Data.org API.

<p align="center">
  <img src="docs/img/live-api.png" alt="Terminal capture dated 1 Dec 2026: curl against the Railway deployment. /health returns status ok; /api/v1/leagues?limit=3 returns HTTP/2 200 with x-cache HIT, x-ratelimit-limit 50, x-ratelimit-remaining 49 and x-ratelimit-reset 3600, and lists La Liga, Premier League and UEFA Champions League" width="820" />
</p>

**TypeScript · Node.js 22 · Express 5 · Prisma 7 · PostgreSQL · Redis · BullMQ · Socket.io · Docker**

<p align="center">
  <a href="https://github.com/gunnarwrld/futbol_data_aggregator_api/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gunnarwrld/futbol_data_aggregator_api/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

> **Status:** deployed on Railway at <https://futboldataaggregatorapi-production.up.railway.app>
> (public reads only, for example `/health` and `/api/v1/leagues`). It runs on football-data.org's free plan:
> current season, delayed scores, no goal scorers or cards. `/api/v1/status` shows when each part of the data
> was last refreshed. There is no web client; this is an API.

## Highlights

- **Quota-aware sync.** Four BullMQ job schedulers: leagues daily at 03:00, teams daily at 04:00, matches
  every 6 hours and scores in play every 5 minutes. Only the leagues in `SYNC_LEAGUE_IDS` are requested, the
  live job only calls the provider while a watched match is between 15 minutes before kickoff and 3 hours
  after, and a refusal stops the loop. The free plan allows 10 requests a minute; with the three default
  leagues each job makes at most 3.
  Proved by `tests/unit/syncQuota.test.ts`. → [Sync schedule and quota](docs/sync.md)
- **Failures are visible.** A sync that did not get its data fails its job instead of ending as completed, and
  `/api/v1/status` shows the last success, the last error and whether the data is stale. An invalid key or a
  rate limit is not retried. Proved by `tests/unit/syncJob.test.ts`, `tests/unit/status.service.test.ts` and
  `tests/integration/status.test.ts`. → [Data status](docs/api.md#data-status)
- **Score push.** Score and status changes go out as `match:update` on the Socket.io path
  `/api/v1/realtime`, to the `match:<id>` and `live-matches` rooms.
  Send `subscribe:match` or `unsubscribe:match` with a match UUID, or `subscribe:live-matches` or
  `unsubscribe:live-matches` without a payload. Each socket gets 50 match rooms and 20 subscription
  events per 10 seconds. Optional callbacks receive `{ ok: true }` or `{ ok: false, code }` with
  `INVALID_MATCH_ID`, `TOO_MANY_SUBSCRIPTIONS` or `RATE_LIMITED`. Delivery stays on one instance.
- **API keys and rate limits.** Reads are public, writes need an API key and key administration needs an
  admin key. Keys are stored as SHA-256 hashes. A Redis sliding window allows 50 requests an hour per IP
  without a key, and 1,000 (standard) or 5,000 (premium) per key, or a custom limit set when the key is
  made. Proved by `tests/integration/authorization.test.ts`, `tests/unit/apiKey.service.test.ts` and
  `tests/unit/slidingWindowRateLimiter.test.ts`. → [API reference](docs/api.md)
- **Redis response cache** on list and detail GETs (`X-Cache: HIT`/`MISS`). Every write changes the resource's
  cache version, so a slow read cannot put an old body back, and error responses are never stored. Proved by
  `tests/unit/cache.test.ts` and `tests/integration/cacheStore.test.ts`. → [API reference](docs/api.md#cache)
- **Survives a sleeping database.** Resource GET and HEAD requests retry once after 2 seconds when idle
  Postgres times out, then return `503 DATABASE_UNAVAILABLE` with `Retry-After: 5` instead of a 500.
  Proved by `tests/unit/catchAsync.test.ts` and `tests/unit/errorHandler.test.ts`.

## Architecture

HTTP traffic and the BullMQ workers share one Node process. `src/server.ts` starts listening before it
imports the workers, so a slow Redis cannot block startup (`tests/unit/listen.test.ts`).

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
    jobs --> fd[football-data.org]
    jobs --> svc
    jobs -->|match:update| io["Socket.io<br/>/api/v1/realtime"] --> sub([subscribers])
```

| Layer | Folder | Responsibility |
|---|---|---|
| Routes | `src/routes/` | Mount `/api/v1` resources and attach the cache to selected GETs |
| Controllers | `src/controllers/` | Read query and body, pick the status code, shape the JSON envelope |
| Services | `src/services/` | Business rules, API key hashing, football-data.org sync, live-poll gate, data status |
| Repositories | `src/repositories/` | Prisma queries |
| Integrations | `src/integrations/` | football-data.org HTTP client, response validation and status mapping |
| Workers | `src/workers/index.ts` | The four BullMQ queues and their schedulers |
| Middleware | `src/middleware/` | Auth, admin check, rate limiters, cache, error handler |
| Config | `src/config/` | Zod-validated environment, logger, Prisma, Redis, BullMQ, Socket.io |

The data model in `prisma/schema.prisma` is `League`, `Team`, `Player`, `Match`, `MatchEvent`,
`SyncStatus` and `ApiKey`.

## Quick start

With Docker Compose (PostgreSQL 16, Redis 7 and the API; the container runs `prisma migrate deploy` first):

```bash
git clone https://github.com/gunnarwrld/futbol_data_aggregator_api.git
cd futbol_data_aggregator_api
FOOTBALL_DATA_API_KEY=your_api_key_here docker compose up --build --wait
curl http://localhost:3000/health
curl http://localhost:3000/api/v1/leagues
```

On your machine you need Node.js 22, PostgreSQL and Redis:

```bash
npm install
cp .env.example .env        # DATABASE_URL and FOOTBALL_DATA_API_KEY are required
npm run db:generate
npm run db:migrate          # the database in DATABASE_URL must already exist
npm run dev                 # API, Socket.io and BullMQ workers together
```

The API boots with a placeholder key, but sync jobs fail until you use a real one:
[register for a free football-data.org key](https://www.football-data.org/client/register). With a real key an
empty database starts to fill right after startup. Environment variables, the first admin key and the Railway
setup are in [docs/deployment.md](docs/deployment.md). `TRUST_PROXY_HOPS` defaults to `0`, so a forged
`X-Forwarded-For` cannot pick a new anonymous rate-limit bucket. Set it to the real hop count only behind a
trusted proxy.

## Tests and CI

```bash
npm run lint
npm run typecheck
npm run test:unit           # mocks Postgres, Redis and football-data.org
npm run test:integration    # needs PostgreSQL and Redis
npm run test:coverage       # both suites with coverage thresholds, as CI runs them
```

There are 49 test files: 36 unit and 13 integration files that run against real PostgreSQL and Redis.
Coverage thresholds are 90% lines and statements, 85% functions and 80% branches. On PostgreSQL 18,
286 tests pass with 95.69% statements, 92% branches, 95.81% functions and 96.23% lines covered.

[`ci.yml`](.github/workflows/ci.yml) runs on pushes to `main` and on pull requests: lint, typecheck and
`test:coverage` against PostgreSQL 18 (the production version) and Redis 7 service containers, plus a
Docker image build.
Husky runs `npm test` before each commit and Commitlint checks each message.

## Limits

- football-data.org's free plan delays scores and has no goals, cards or line-ups, so the sync fills no match
  events or players. Its limit is 10 requests a minute. The app does not count requests itself; it limits them
  by design and stops on a refusal.
- `Match.status` stores the football-data.org status. Older rows may still be `LIVE`. A match with no score
  yet has `homeScore` and `awayScore` null.
- The Railway Postgres sleeps when idle, so the first request after a pause can be slow or return a 503.
- Socket.io accepts any origin by default. Set `CORS_ORIGINS` to comma-separated browser origins.
  Clients without an Origin header can connect. Each instance allows 5,000 sockets, up to 100 per
  client address (found with `TRUST_PROXY_HOPS`), and messages up to 10,000 bytes.
- The single-run guarantee across several API instances comes from BullMQ's Redis-backed schedulers; no
  test runs more than one instance.

## License

MIT, see [LICENSE](LICENSE).
