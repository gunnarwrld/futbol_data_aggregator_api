import { afterEach, describe, expect, it, vi } from 'vitest';
import { READINESS_TIMEOUT_MS, probe } from '../../src/controllers/health.controller.js';

describe('readiness probe', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes when the check resolves', async () => {
    await expect(probe(async () => 'PONG')).resolves.toBe(true);
  });

  it('fails when the check rejects', async () => {
    await expect(probe(async () => Promise.reject(new Error('down')))).resolves.toBe(false);
  });

  it('fails a check that hangs past the timeout', async () => {
    vi.useFakeTimers();

    const result = probe(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS);

    await expect(result).resolves.toBe(false);
  });

  it('uses a timeout of about 2 s', () => {
    expect(READINESS_TIMEOUT_MS).toBe(2_000);
  });
});
