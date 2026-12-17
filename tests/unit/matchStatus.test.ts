import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatchStatus } from '@prisma/client';
import { logger } from '../../src/config/logger.js';
import {
  MATCH_STATUS_BY_SHORT_CODE,
  createMatchStatusMapper,
} from '../../src/services/matchStatus.js';

describe('createMatchStatusMapper', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['TBD', 'SCHEDULED'],
    ['NS', 'SCHEDULED'],
    ['1H', 'LIVE'],
    ['2H', 'LIVE'],
    ['ET', 'LIVE'],
    ['P', 'LIVE'],
    ['LIVE', 'LIVE'],
    ['HT', 'PAUSED'],
    ['BT', 'PAUSED'],
    ['SUSP', 'PAUSED'],
    ['INT', 'PAUSED'],
    ['FT', 'FINISHED'],
    ['AET', 'FINISHED'],
    ['PEN', 'FINISHED'],
    ['PST', 'POSTPONED'],
    ['CANC', 'CANCELLED'],
    ['ABD', 'ABANDONED'],
    ['AWD', 'AWARDED'],
    ['WO', 'AWARDED'],
  ])('maps %s to %s', (shortCode, expected) => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    expect(createMatchStatusMapper()(shortCode)).toBe(expected);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('covers every upstream code in the table and only uses enum values', () => {
    expect(Object.keys(MATCH_STATUS_BY_SHORT_CODE)).toHaveLength(19);
    const enumValues = Object.values(MatchStatus) as string[];
    for (const status of Object.values(MATCH_STATUS_BY_SHORT_CODE)) {
      expect(enumValues).toContain(status);
    }
  });

  it('returns null for an unknown code and warns once per code per mapper', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const toMatchStatus = createMatchStatusMapper();

    expect(toMatchStatus('ZZZ')).toBeNull();
    expect(toMatchStatus('ZZZ')).toBeNull();
    expect(toMatchStatus('YYY')).toBeNull();

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith({ statusShort: 'ZZZ' }, expect.any(String));
    expect(warnSpy).toHaveBeenCalledWith({ statusShort: 'YYY' }, expect.any(String));

    // A new sync run gets a new mapper and warns again.
    createMatchStatusMapper()('ZZZ');
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });

  it('does not treat Object prototype keys as known codes', () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    expect(createMatchStatusMapper()('constructor')).toBeNull();
    expect(createMatchStatusMapper()('toString')).toBeNull();
  });
});
