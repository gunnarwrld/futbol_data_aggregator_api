import { describe, it, expect } from 'vitest';
import { corsOriginsSchema, parseCorsOrigins, toCorsOrigin } from '../../src/config/corsOrigins.js';
import { config } from '../../src/config/index.js';

describe('CORS_ORIGINS', () => {
  it('allows any origin when unset or empty', () => {
    expect(corsOriginsSchema.parse(undefined)).toEqual([]);
    expect(parseCorsOrigins('')).toEqual([]);
    expect(parseCorsOrigins('   ')).toEqual([]);
    expect(config.CORS_ORIGINS).toEqual([]);
    expect(toCorsOrigin([])).toBe('*');
  });

  it('parses a spaced list, normalizes each origin and drops duplicates', () => {
    expect(
      parseCorsOrigins(
        ' https://App.Example.com/ , http://localhost:5173,https://app.example.com:443, ',
      ),
    ).toEqual(['https://app.example.com', 'http://localhost:5173']);
    expect(corsOriginsSchema.parse('https://a.example')).toEqual(['https://a.example']);
  });

  it('passes a non-empty list through as the allowlist', () => {
    expect(toCorsOrigin(['https://a.example'])).toEqual(['https://a.example']);
  });

  it('rejects values that are not bare http(s) origins', () => {
    expect(corsOriginsSchema.safeParse('*').success).toBe(false);
    expect(corsOriginsSchema.safeParse('app.example.com').success).toBe(false);
    expect(corsOriginsSchema.safeParse('ftp://app.example.com').success).toBe(false);
    expect(corsOriginsSchema.safeParse('https://app.example.com/path').success).toBe(false);
    expect(corsOriginsSchema.safeParse('https://app.example.com?x=1').success).toBe(false);
    expect(corsOriginsSchema.safeParse('https://user:pw@app.example.com').success).toBe(false);
  });
});
