import { z } from 'zod';

/**
 * Parse `CORS_ORIGINS`.
 *
 * An empty string means any origin. Otherwise the value must be a
 * comma-separated list of bare `http(s)://host[:port]` origins. Each entry is
 * normalized to the form browsers send in the `Origin` header (lowercase host,
 * no default port, no trailing slash). Duplicates are removed and order is
 * preserved.
 */
export function parseCorsOrigins(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];

  const seen = new Set<string>();
  const origins: string[] = [];

  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (token.length === 0) continue;

    let url: URL;
    try {
      url = new URL(token);
    } catch {
      throw new Error(
        `CORS_ORIGINS must be a comma-separated list of origins such as https://app.example.com (received "${token}")`,
      );
    }

    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      throw new Error(
        `CORS_ORIGINS entries must be bare http(s) origins without a path (received "${token}")`,
      );
    }

    if (!seen.has(url.origin)) {
      seen.add(url.origin);
      origins.push(url.origin);
    }
  }

  return origins;
}

/**
 * Env schema for `CORS_ORIGINS`.
 * Missing values allow any origin.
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
