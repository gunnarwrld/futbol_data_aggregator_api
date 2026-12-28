import { describe, expect, it } from 'vitest';
import { redis } from '../../src/config/redis.js';
import { invalidateCache, namespaceVersion, setIfVersion } from '../../src/middleware/cache.js';

describe('setIfVersion against Redis', () => {
  it('writes with a TTL while the version matches', async () => {
    const version = await namespaceVersion('leagues');

    await expect(setIfVersion('leagues', version, 'leagues:test', 60, { ok: true })).resolves.toBe(
      true,
    );

    expect(await redis.get('leagues:test')).toBe(JSON.stringify({ ok: true }));
    const ttl = await redis.ttl('leagues:test');
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('writes nothing once the family version has been bumped', async () => {
    const version = await namespaceVersion('matches:live');
    await invalidateCache('matches:*');

    await expect(
      setIfVersion('matches:live', version, 'matches:live:test', 60, { stale: true }),
    ).resolves.toBe(false);

    expect(await redis.exists('matches:live:test')).toBe(0);
  });

  it('writes nothing when the version key is missing', async () => {
    await expect(setIfVersion('teams', '1', 'teams:test', 60, [])).resolves.toBe(false);

    expect(await redis.exists('teams:test')).toBe(0);
    expect(await redis.exists('cachever:teams')).toBe(0);
  });

  it('rejects a version read before the key was lost and then invalidated', async () => {
    const version = await namespaceVersion('players');
    await redis.flushdb(); // Redis restarted empty during a slow read
    await invalidateCache('players:*');

    await expect(
      setIfVersion('players', version, 'players:test', 60, { stale: true }),
    ).resolves.toBe(false);
    expect(await redis.exists('players:test')).toBe(0);
  });

  it('rejects a version read before the key was lost and then recreated', async () => {
    const version = await namespaceVersion('players');
    await redis.flushdb(); // Redis restarted empty during a slow read
    const recreated = await namespaceVersion('players');

    expect(recreated).not.toBe(version);
    await expect(
      setIfVersion('players', version, 'players:test', 60, { stale: true }),
    ).resolves.toBe(false);
    expect(await redis.exists('players:test')).toBe(0);
  });
});
