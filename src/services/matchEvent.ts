import { type ApiFootballFixtureEvent } from '../types/index.js';

/**
 * API-Football event `type` (lower case) to our `MatchEvent.eventType`.
 * `Goal` and `Card` are refined by the `detail` field in `mapEventType`.
 */
const EVENT_TYPE_MAP: Record<string, string> = {
  goal: 'GOAL',
  card: 'CARD',
  subst: 'SUBSTITUTION',
  var: 'VAR',
};

/**
 * Goal details that are not a plain goal. Anything else (including
 * "Normal Goal" and unknown details) stays `GOAL`; the raw detail is stored.
 */
const GOAL_DETAIL_MAP: Record<string, string> = {
  'own goal': 'OWN_GOAL',
  penalty: 'PENALTY_GOAL',
  'missed penalty': 'MISSED_PENALTY',
};

/**
 * Map an API-Football event to our event type. Type and detail are compared
 * case-insensitively.
 *
 * The detail strings come from third-party mirrors of the v3 docs and have not
 * been checked against a real response; see the README.
 */
export function mapEventType(type: string, detail: string): string {
  const kind = type.trim().toLowerCase();
  const normalizedDetail = detail.trim().toLowerCase();

  if (kind === 'goal') {
    return GOAL_DETAIL_MAP[normalizedDetail] ?? 'GOAL';
  }

  if (kind === 'card') {
    // "Second Yellow card" also contains "yellow", so it is checked first.
    if (normalizedDetail.includes('second yellow')) return 'SECOND_YELLOW';
    if (normalizedDetail.includes('yellow')) return 'YELLOW_CARD';
    if (normalizedDetail.includes('red')) return 'RED_CARD';
    return 'CARD';
  }

  return EVENT_TYPE_MAP[kind] ?? type.toUpperCase();
}

/**
 * Upstream identity of an event, unique per match:
 * `teamExtId:rawType:elapsed:extra:playerExtId` (`extra` 0 and player `none`
 * when null).
 *
 * `extra` separates stoppage-time events (90+2 and 90+5). The detail and the
 * assist are left out on purpose: API-Football commonly fills in the assist
 * or corrects the detail after the first report, and including them would
 * store the same event again each time. Those fields are updated in place.
 */
export function matchEventSourceKey(event: ApiFootballFixtureEvent): string {
  return [
    event.team.id,
    event.type,
    event.time.elapsed,
    event.time.extra ?? 0,
    event.player.id ?? 'none',
  ].join(':');
}
