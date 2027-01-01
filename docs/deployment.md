# Deployment and configuration

## Environment variables

Defined and validated with Zod in `src/config/index.ts`; the process exits before listening if a required
value is missing or invalid.

| Name | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | yes | — | PostgreSQL for the app and the Prisma CLI |
| `FOOTBALL_DATA_API_KEY` | yes | none | football-data.org key, sent as the `X-Auth-Token` header. [Free registration](https://www.football-data.org/client/register) |
| `FOOTBALL_DATA_BASE_URL` | no | `https://api.football-data.org/v4` | football-data.org base URL |
| `REDIS_URL` | no | `redis://localhost:6379` | Cache, rate limits and BullMQ |
| `SYNC_LEAGUE_IDS` | no | `2021,2014,2001` | football-data.org competition ids to sync. Empty syncs nothing |
| `PORT` | no | `3000` | HTTP port |
| `NODE_ENV` | no | `development` | `development`, `production` or `test` |
| `LOG_LEVEL` | no | `info` | Pino level |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS` | no | `900000`, `100` | Only the unmounted limiter; no effect on live limits |
| `TRUST_PROXY_HOPS` | no | `0` | Proxy hops trusted for the client IP. `0` ignores `X-Forwarded-For`. Never treat this as `true`: a spoofed header would get a new rate-limit bucket. On Railway set `1` only after checking the real hop count |
| `CORS_ORIGINS` | no | unset | Comma-separated browser origins that may open Socket.io connections. Unset accepts any origin. The REST API is not affected |
| `METRICS_TOKEN` | no | unset | Bearer token for `GET /metrics`. Unset keeps the route closed with 404 |

Prisma 7 uses the `pg` driver adapter. The connection string is read from `DATABASE_URL` in
`src/config/database.ts` and `prisma.config.ts`, not from `schema.prisma`.

## Docker

The `Dockerfile` builds a Node 22 image that exposes port 3000 and checks `/health`. Its entrypoint
(`docker/entrypoint.sh`) runs `prisma migrate deploy` and then `node dist/server.js`. `docker-compose.yml`
adds PostgreSQL 16 and Redis 7, and the Postgres init script creates the `futbol_data_test` database the
integration tests use.

## Production run

```bash
npm run build
npm start
npm run admin:create-key -- "Production admin"   # after migrations; prints the raw key once
```

`admin:create-key` runs from `dist/`, so it needs `npm run build` first.

## Railway

The public deployment runs the Docker image on Railway with managed Postgres and Redis. Idle Railway Postgres
can sleep; see the database outage handling in [api.md](api.md). Watch the football-data.org limit of
10 requests a minute when you run more than one environment against the same key: each one runs its own schedulers.

The migration `20261231190000_honest_match_statuses` turns `Match.status` into an enum and allows null
scores. It keeps every row. `LIVE` stays valid so the previous program can still write during a rolling
deploy. Unplayed `SCHEDULED` rows stored as 0-0 become null scores. A finished 0-0 stays 0-0.

After a deployment, `GET /api/v1/status` shows whether each sync worked and when. The first sync of an empty
database starts by itself.

### Upgrading a database synced from API-Football

The two providers use different ids. The migration `20261229120100_switch_to_football_data_ids` gives the
Premier League, La Liga and Champions League rows their new ids and clears the old ids of teams, players and
matches. It deletes nothing, so teams and matches synced from the old provider stay as separate rows. Set
`FOOTBALL_DATA_API_KEY` before deploying: the process does not start without it. If `SYNC_LEAGUE_IDS` is set,
replace its ids too. `API_FOOTBALL_KEY`, `API_FOOTBALL_BASE_URL` and `SYNC_SEASON` are no longer read.
