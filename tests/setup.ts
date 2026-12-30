/**
 * Defaults for tests that import config. Vitest also injects `test.env`.
 * Existing process env (CI service URLs) wins.
 */
process.env.NODE_ENV ??= 'test';
process.env.PORT ??= '3000';
process.env.DATABASE_URL ??= 'postgresql://futbol:futbol@localhost:5432/futbol_data_test';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6379/1';
process.env.FOOTBALL_DATA_API_KEY ??= 'test_api_key';
process.env.FOOTBALL_DATA_BASE_URL ??= 'https://api.football-data.org/v4';
process.env.LOG_LEVEL ??= 'error';
