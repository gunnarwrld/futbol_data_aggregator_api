# Fútbol Data Aggregator API

A TypeScript REST API that pulls league, team and fixture data from [API-Football](https://www.api-football.com/),
stores it in PostgreSQL, and serves it through cached, rate-limited Express endpoints. Background sync runs
as BullMQ jobs, and live score changes are pushed to subscribers over Socket.io.

<p align="center">
  <img src="docs/img/live-api.png" alt="Terminal capture dated 1 Dec 2026: curl against the Railway deployment. /health returns status ok; /api/v1/leagues?limit=3 returns HTTP/2 200 with x-cache HIT, x-ratelimit-limit 50, x-ratelimit-remaining 49 and x-ratelimit-reset 3600, and lists La Liga, Premier League and UEFA Champions League" width="820" />
</p>

**TypeScript · Node.js 22 · Express 5 · Prisma 7 · PostgreSQL · Redis · BullMQ · Socket.io · Docker**

<p align="center">
  <a href="https://github.com/gunnarwrld/futbol_data_aggregator_api/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gunnarwrld/futbol_data_aggregator_api/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

> **Status:** deployed on Railway at <https://futboldataaggregatorapi-production.up.railway.app>
> (public reads only, for example `/health` and `/api/v1/leagues`). It runs on API-Football's free plan,
> which only serves seasons 2022–2024, so team and fixture sync use `SYNC_SEASON=2024` and the fixture
> tables can be empty. There is no web client; this is an API.

## Highlights

- **Quota-aware sync.** Four BullMQ job schedulers: leagues daily at 03:00, teams daily at 04:00, fixtures
  every 6 hours and live scores every 60 seconds. Only the leagues in `SYNC_LEAGUE_IDS` are requested, the
  live job only calls API-Football while a watched match is between 15 minutes before kickoff and 3 hours
  after, and a 403 or 429 stops the loop. With the three default leagues a quiet day costs 18 upstream
  requests, well under the free plan's 100 a day.
  Proved by `tests/unit/syncQuota.test.ts`. → [Sync schedule and quota](docs/sync.md)
- **Real-time push.** Score changes go out as `match:update` and new events as `match:event` on the
  Socket.io path `/api/v1/realtime`, to the `match:<id>` and `live-matches` rooms.
  The broadcasts are proved by `tests/unit/syncLiveMatches.service.test.ts`; no test connects a real
  Socket.io client or covers the subscribe events.
- **API keys and rate limits.** Reads are public, writes need an API key and key administration needs an
  admin key. Keys are stored as SHA-256 hashes. A Redis sliding window allows 50 requests an hour per IP
  without a key, and 1,000 (standard) or 5,000 (premium) per key, or a custom limit set when the key is
  made. Proved by `tests/integration/authorization.test.ts`, `tests/unit/apiKey.service.test.ts` and
  `tests/unit/slidingWindowRateLimiter.test.ts`. → [API reference](docs/api.md)
- **Redis response cache** on list and detail GETs (`X-Cache: HIT`/`MISS`), dropped on writes, and never
  storing an error response. Proved by `tests/unit/cache.test.ts` and `tests/integration/leagues.test.ts`.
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
    jobs --> af[API-Football]
    jobs --> svc
    jobs -->|match:update / match:event| io["Socket.io<br/>/api/v1/realtime"] --> sub([subscribers])
```

| Layer | Folder | Responsibility |
|---|---|---|
| Routes | `src/routes/` | Mount `/api/v1` resources and attach the cache to selected GETs |
| Controllers | `src/controllers/` | Read query and body, pick the status code, shape the JSON envelope |
| Services | `src/services/` | Business rules, API key hashing, API-Football sync, live-poll gate |
| Repositories | `src/repositories/` | Prisma queries |
| Integrations | `src/integrations/apiFootball.ts` | API-Football HTTP client |
| Workers | `src/workers/index.ts` | The four BullMQ queues and their schedulers |
| Middleware | `src/middleware/` | Auth, admin check, rate limiters, cache, error handler |
| Config | `src/config/` | Zod-validated environment, logger, Prisma, Redis, BullMQ, Socket.io |

The data model in `prisma/schema.prisma` is `League`, `Team`, `Player`, `Match`, `MatchEvent` and `ApiKey`.

## Quick start

With Docker Compose (PostgreSQL 16, Redis 7 and the API; the container runs `prisma migrate deploy` first):

```bash
git clone https://github.com/gunnarwrld/futbol_data_aggregator_api.git
cd futbol_data_aggregator_api
API_FOOTBALL_KEY=your_api_key_here docker compose up --build --wait
curl http://localhost:3000/health
curl http://localhost:3000/api/v1/leagues
```

On your machine you need Node.js 22, PostgreSQL and Redis:

```bash
npm install
cp .env.example .env        # DATABASE_URL and API_FOOTBALL_KEY are required
npm run db:generate
npm run db:migrate          # the database in DATABASE_URL must already exist
npm run dev                 # API, Socket.io and BullMQ workers together
```

The API boots with a placeholder key, but sync jobs fail until you use a real API-Football key, and every
sync request counts against that key's daily quota. A fresh database stays empty until the league sync job
runs (cron `0 3 * * *`, server time) or you create rows with an API key. Environment variables, the first
admin key and the Railway setup are in [docs/deployment.md](docs/deployment.md).

## Tests and CI

```bash
npm run lint
npm run typecheck
npm run test:unit           # mocks Postgres, Redis and API-Football
npm run test:integration    # needs PostgreSQL and Redis
npm run test:coverage       # both suites with coverage thresholds, as CI runs them
```

There are 38 test files: 30 unit and 8 HTTP integration files that run against real PostgreSQL and Redis.
Coverage thresholds are 90% lines and statements, 85% functions and 80% branches. The capture below is
one local `test:coverage` run.

<p align="center">
  <img src="docs/img/tests.png" alt="Terminal: npm run test:coverage reports 38 test files and 182 tests passed, with 93.77% statements, 89.47% branches, 93.56% functions and 94.26% lines covered" width="720" />
</p>

[`ci.yml`](.github/workflows/ci.yml) runs on pushes to `main` and on pull requests: lint, typecheck and
`test:coverage` against PostgreSQL 16 and Redis 7 service containers, plus a Docker image build.
Husky runs `npm test` before each commit and Commitlint checks each message.

## Limits

- API-Football's free plan serves seasons 2022–2024 only and about 100 requests a day. The app does not
  count requests itself; it limits them by design and stops on a 403 or 429.
- The live job makes one extra `GET /fixtures/events` call per tracked live fixture on each tick. One live match
  can cost 2 requests a minute, so it can use up 100 requests in under an hour.
- The Railway Postgres sleeps when idle, so the first request after a pause can be slow or return a 503.
- Socket.io allows any origin, and no test covers a real client connection.
- The single-run guarantee across several API instances comes from BullMQ's Redis-backed schedulers; no
  test runs more than one instance.

## License

MIT, see [LICENSE](LICENSE).
