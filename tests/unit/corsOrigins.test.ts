import { describe, it, expect } from 'vitest';
import { corsOriginsSchema, parseCorsOrigins, toCorsOrigin } from '../../src/config/corsOrigins.js';

describe('CORS_ORIGINS', () => {
  it('allows any origin when unset or blank', () => {
    expect(corsOriginsSchema.parse(undefined)).toEqual([]);
    expect(parseCorsOrigins('')).toEqual([]);
    expect(parseCorsOrigins('   ')).toEqual([]);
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

  it('rejects a nonblank value with no origins instead of allowing any origin', () => {
    expect(() => parseCorsOrigins(',')).toThrow('CORS_ORIGINS lists no origins');
    expect(() => parseCorsOrigins(' , ')).toThrow('CORS_ORIGINS lists no origins');
    expect(corsOriginsSchema.safeParse(',').success).toBe(false);
  });

  it('rejects values that are not bare http(s) origins', () => {
    expect(corsOriginsSchema.safeParse('*').success).toBe(false);
    expect(corsOriginsSchema.safeParse('app.example.com').success).toBe(false);
    expect(corsOriginsSchema.safeParse('ftp://app.example.com').success).toBe(false);
    expect(corsOriginsSchema.safeParse('https://app.example.com/path').success).toBe(false);
    expect(corsOriginsSchema.safeParse('https://app.example.com?x=1').success).toBe(false);
    expect(corsOriginsSchema.safeParse('https://user:pw@app.example.com').success).toBe(false);
  });

  it('names the entry position without echoing the rejected value', () => {
    const secret = 'https://admin:hunter2@app.example.com/?token=abc123';
    const result = corsOriginsSchema.safeParse(`https://ok.example,${secret}`);

    expect(result.success).toBe(false);
    const message = result.error?.issues[0]?.message ?? '';
    expect(message).toBe(
      'CORS_ORIGINS entry 2 must be a bare http(s) origin such as https://app.example.com',
    );
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('abc123');
    expect(() => parseCorsOrigins('not a url')).toThrow('CORS_ORIGINS entry 1 must be');
  });
});
