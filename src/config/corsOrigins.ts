import { z } from 'zod';

const EXPECTED_SYNTAX = 'a bare http(s) origin such as https://app.example.com';

/**
 * Parse `CORS_ORIGINS`.
 *
 * A blank string means any origin. Otherwise the value must be a
 * comma-separated list of bare `http(s)://host[:port]` origins. Each entry is
 * normalized to the form browsers send in the `Origin` header (lowercase host,
 * no default port, no trailing slash). Duplicates are removed and order is
 * preserved.
 *
 * A nonblank value with no origins (e.g. `","`) is an error, not a wildcard.
 * Errors name the 1-based entry position only: an entry may contain
 * credentials or query secrets, so it is never echoed.
 */
export function parseCorsOrigins(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];

  const seen = new Set<string>();
  const origins: string[] = [];

  for (const [index, part] of trimmed.split(',').entries()) {
    const token = part.trim();
    if (token.length === 0) continue;

    const invalid = new Error(`CORS_ORIGINS entry ${String(index + 1)} must be ${EXPECTED_SYNTAX}`);

    let url: URL;
    try {
      url = new URL(token);
    } catch {
      throw invalid;
    }

    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      throw invalid;
    }

    if (!seen.has(url.origin)) {
      seen.add(url.origin);
      origins.push(url.origin);
    }
  }

  if (origins.length === 0) {
    throw new Error(
      `CORS_ORIGINS lists no origins; leave it empty to allow any origin, or give ${EXPECTED_SYNTAX}`,
    );
  }

  return origins;
}

/**
 * Env schema for `CORS_ORIGINS`.
 * Missing or blank values allow any origin.
 */
export const corsOriginsSchema = z
  .string()
  .default('')
  .transform((value, ctx) => {
    try {
      return parseCorsOrigins(value);
    } catch (err) {
      ctx.addIssue(err instanceof Error ? err.message : 'Invalid CORS_ORIGINS');
      return z.NEVER;
    }
  });

/**
 * `origin` option for the `cors` package and Socket.io.
 * An empty allowlist becomes `'*'`; a list only allows the listed origins.
 */
export function toCorsOrigin(origins: readonly string[]): '*' | string[] {
  return origins.length === 0 ? '*' : [...origins];
}
