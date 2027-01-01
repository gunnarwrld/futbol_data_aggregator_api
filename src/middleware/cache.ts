import { createHash, randomBytes } from 'node:crypto';
import { type Request, type Response, type NextFunction } from 'express';
import { redis } from '../config/redis.js';
import { logger } from '../config/logger.js';

/** Redis keys longer than this are replaced with a SHA-256 digest. */
export const MAX_CACHE_KEY_LENGTH = 512;

const VERSION_KEY_PREFIX = 'cachever:';

// Local to this process. An older in-flight bump cannot clear a newer failure.
const bypass = new Map<string, symbol>();

/**
 * A body is an error envelope when the API reports failure.
 * Those must never be stored: the cache only keeps the JSON body, so a
 * cached 500 would later be replayed with Express's default status 200.
 */
export function isErrorResponseBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;

  const record = body as { success?: unknown; error?: unknown };
  if (record.success === false) return true;

  return 'error' in record && record.error != null && typeof record.error === 'object';
}

/**
 * Only 2xx payloads that are not error envelopes are safe to store.
 */
export function shouldStoreResponse(statusCode: number, body: unknown): boolean {
  return statusCode >= 200 && statusCode < 300 && !isErrorResponseBody(body);
}

/**
 * Resource family for a cache prefix or invalidation pattern.
 * `matches:live` and `matches:*` both belong to `matches`, so one version
 * bump clears list, detail, and live entries together.
 */
export function cacheFamily(prefixOrPattern: string): string {
  const trimmed = prefixOrPattern.endsWith(':*') ? prefixOrPattern.slice(0, -2) : prefixOrPattern;
  const separator = trimmed.indexOf(':');
  return separator === -1 ? trimmed : trimmed.slice(0, separator);
}

function versionRedisKey(family: string): string {
  return `${VERSION_KEY_PREFIX}${family}`;
}

/**
 * A new random version. Versions are never reused, so a version read before
 * the key was lost (e.g. Redis restarted empty) cannot match a later one.
 */
function freshVersion(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Current namespace version for a cache prefix.
 * A missing key gets a fresh version; SET NX makes concurrent readers agree.
 */
export async function namespaceVersion(prefix: string): Promise<string> {
  const key = versionRedisKey(cacheFamily(prefix));
  const existing = await redis.get(key);
  if (existing !== null) return existing;

  const fresh = freshVersion();
  const created = await redis.set(key, fresh, 'NX');
  if (created === 'OK') return fresh;

  return (await redis.get(key)) ?? fresh;
}

/**
 * Query names the controllers parse with `Number()`. Only these are
 * normalised, so text filters such as `name=01` keep their exact value.
 */
const NUMERIC_QUERY_PARAMS: ReadonlySet<string> = new Set(['page', 'limit']);

function normalizeQueryValue(name: string, value: string): string {
  if (!NUMERIC_QUERY_PARAMS.has(name) || !/^-?\d+$/.test(value)) return value;

  const asNumber = Number(value);
  if (!Number.isSafeInteger(asNumber)) return value;

  return String(asNumber);
}

function canonicalQuery(
  originalUrl: string,
  allowedQueryParams?: readonly string[],
): { path: string; query: string } {
  const queryIndex = originalUrl.indexOf('?');
  const path = queryIndex === -1 ? originalUrl : originalUrl.slice(0, queryIndex);
  const search = queryIndex === -1 ? '' : originalUrl.slice(queryIndex + 1);

  if (search.length === 0) {
    return { path, query: '' };
  }

  const allowed = allowedQueryParams === undefined ? null : new Set(allowedQueryParams);
  const params = new URLSearchParams(search);
  const entries: [string, string][] = [];

  for (const [name, value] of params.entries()) {
    if (allowed !== null && !allowed.has(name)) continue;
    entries.push([name, normalizeQueryValue(name, value)]);
  }

  entries.sort(([leftName, leftValue], [rightName, rightValue]) => {
    const byName = leftName.localeCompare(rightName);
    return byName === 0 ? leftValue.localeCompare(rightValue) : byName;
  });

  const query = entries
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&');

  return { path, query };
}

function boundCacheKey(prefix: string, version: string, canonical: string): string {
  const key = `${prefix}:v${version}:${canonical}`;
  if (key.length <= MAX_CACHE_KEY_LENGTH) return key;

  const digest = createHash('sha256').update(key).digest('hex');
  return `${prefix}:v${version}:h:${digest}`;
}

/**
 * Canonical cache key: prefix, namespace version, path, and a sorted query.
 * Parameter order does not matter. `page` and `limit` drop leading zeros.
 * When `allowedQueryParams` is set, unknown names are omitted.
 */
export function buildCacheKey(
  prefix: string,
  req: Pick<Request, 'originalUrl'>,
  version: string,
  allowedQueryParams?: readonly string[],
): string {
  const { path, query } = canonicalQuery(req.originalUrl, allowedQueryParams);
  const canonical = query.length > 0 ? `${path}?${query}` : path;
  return boundCacheKey(prefix, version, canonical);
}

/**
 * Writes the cache entry only if the family version still matches, in one
 * Redis command, so an invalidation cannot land between the check and the
 * write. A missing version key means the reader's version was lost, so
 * nothing is written.
 */
const SET_IF_VERSION_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current == false or current ~= ARGV[1] then
  return 0
end
redis.call('SETEX', KEYS[2], ARGV[2], ARGV[3])
return 1
`;

/**
 * Atomically store `body` under `cacheKey` if the version of `prefix` is
 * still `version`. Returns whether the entry was written.
 */
export async function setIfVersion(
  prefix: string,
  version: string,
  cacheKey: string,
  ttlSeconds: number,
  body: unknown,
): Promise<boolean> {
  const written = await redis.eval(
    SET_IF_VERSION_SCRIPT,
    2,
    versionRedisKey(cacheFamily(prefix)),
    cacheKey,
    version,
    String(ttlSeconds),
    JSON.stringify(body),
  );
  return written === 1;
}

async function storeIfCurrent(
  cacheKey: string,
  ttlSeconds: number,
  body: unknown,
  prefix: string,
  version: string,
): Promise<void> {
  try {
    const written = await setIfVersion(prefix, version, cacheKey, ttlSeconds, body);
    if (!written) {
      logger.debug({ cacheKey, version }, 'Skipping stale cache refill');
    }
  } catch (err) {
    logger.error({ err, cacheKey }, 'Failed to write to cache');
  }
}

/**
 * Redis cache middleware factory.
 *
 * Intercepts GET requests and checks Redis for a cached response.
 * If found, returns the cached data immediately. If not, the response
 * is intercepted and stored in Redis for subsequent requests.
 *
 * Error responses are not stored. A previously stored error envelope is
 * deleted and treated as a miss so visitors never receive it as HTTP 200.
 *
 * The namespace version is read before the handler runs. A store after
 * `invalidateCache` is skipped so a stale body cannot refill the cache.
 *
 * @param ttlSeconds - Time-to-live for cached entries in seconds (default: 300 = 5 minutes)
 * @param keyPrefix - Prefix for cache keys to namespace by resource type
 * @param allowedQueryParams - Query names that affect the response; others are omitted from the key
 *
 * @example
 * ```ts
 * // Cache league list for 10 minutes
 * router.get('/leagues', cacheMiddleware(600, 'leagues'), leagueController.findAll);
 *
 * // Cache individual match for 30 seconds (live data)
 * router.get('/matches/:id', cacheMiddleware(30, 'match'), matchController.findById);
 * ```
 */
export const cacheMiddleware = (
  ttlSeconds = 300,
  keyPrefix = 'cache',
  allowedQueryParams?: readonly string[],
) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // Only cache GET requests
    if (req.method !== 'GET') {
      next();
      return;
    }

    const family = cacheFamily(keyPrefix);
    if (bypass.has(family)) {
      res.setHeader('X-Cache', 'BYPASS');
      next();
      return;
    }

    let cacheKey = `${keyPrefix}:${req.originalUrl}`;

    try {
      const version = await namespaceVersion(keyPrefix);
      cacheKey = buildCacheKey(keyPrefix, req, version, allowedQueryParams);
      const cached = await redis.get(cacheKey);

      if (bypass.has(family)) {
        res.setHeader('X-Cache', 'BYPASS');
        next();
        return;
      }
      if (cached) {
        const parsed: unknown = JSON.parse(cached);

        if (!isErrorResponseBody(parsed)) {
          logger.debug({ cacheKey }, 'Cache HIT');
          res.setHeader('X-Cache', 'HIT');
          res.json(parsed);
          return;
        }

        logger.warn({ cacheKey }, 'Discarding cached error response');
        await redis.del(cacheKey);
      }

      logger.debug({ cacheKey }, 'Cache MISS');
      res.setHeader('X-Cache', 'MISS');

      // Intercept the response to cache it. Error payloads are not stored:
      // a cached 404 would keep hiding a record after it is created.
      const originalJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        if (shouldStoreResponse(res.statusCode, body)) {
          void storeIfCurrent(cacheKey, ttlSeconds, body, keyPrefix, version);
        }

        return originalJson(body);
      }) as Response['json'];

      next();
    } catch (err) {
      // Cache errors should never break the request — log and continue
      logger.error({ err, cacheKey }, 'Cache middleware error');
      next();
    }
  };
};

/**
 * Invalidate cache entries for a resource family by giving it a fresh version.
 * Old keys expire with their TTL. Callers still pass patterns such as
 * `matches:*`; live and list prefixes share the `matches` family.
 *
 * @example
 * ```ts
 * // Invalidate all league cache entries
 * await invalidateCache('leagues:*');
 * ```
 */
export async function invalidateCache(pattern: string): Promise<void> {
  const started = Date.now();
  const family = cacheFamily(pattern);

  const token = Symbol();
  bypass.set(family, token);
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const version = freshVersion();
      await redis.set(versionRedisKey(family), version);
      if (bypass.get(family) === token) bypass.delete(family);
      logger.debug(
        { pattern, family, version, durationMs: Date.now() - started },
        'Cache invalidated',
      );
      return;
    } catch (err) {
      if (attempt === 2) logger.error({ err, pattern }, 'Cache invalidation error');
    }
  }
}
