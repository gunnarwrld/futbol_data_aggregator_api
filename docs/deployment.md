# Deployment and configuration

## Environment variables

Defined and validated with Zod in `src/config/index.ts`; the process exits before listening if a required
value is missing or invalid.

| Name | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | yes | — | PostgreSQL for the app and the Prisma CLI |
| `API_FOOTBALL_KEY` | yes | — | Sent as the `x-apisports-key` header |
| `API_FOOTBALL_BASE_URL` | no | `https://v3.football.api-sports.io` | API-Football base URL |
| `REDIS_URL` | no | `redis://localhost:6379` | Cache, rate limits and BullMQ |
| `SYNC_LEAGUE_IDS` | no | `39,140,2` | League ids to sync. Empty syncs nothing |
| `SYNC_SEASON` | no | `2024` | Season for team and fixture sync; the free plan serves 2022–2024 |
| `PORT` | no | `3000` | HTTP port |
| `NODE_ENV` | no | `development` | `development`, `production` or `test` |
| `LOG_LEVEL` | no | `info` | Pino level |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS` | no | `900000`, `100` | Only the unmounted limiter; no effect on live limits |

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
can sleep; see the database outage handling in [api.md](api.md). Watch the API-Football quota when you run
more than one environment against the same key: each one runs its own schedulers.
