import { normalizeColor, pickUniqueColor } from '../engine/helpers';
import {
  DEFAULT_TOKEN_VALUES,
  DEFAULT_TOTAL_ROUNDS,
  HEX_COLOR_PATTERN,
  MAX_NAME_LENGTH,
  MAX_SEATS_PER_DEVICE,
  MAX_TOKEN_VALUE,
  PLAYER_COLORS,
  truncateCodePoints,
} from '../engine/types';
import { browserStorageAdapter, type StorageAdapter } from './storage';

export const PREFERENCES_KEY = 'cb_prefs_v1';

export interface SavedSeatPref {
  name: string;
  color: string;
}

export interface UserPreferences {
  v: 1;
  hostName: string;
  hostColor: string;
  playerSeats: SavedSeatPref[];
  tokenValues: number[];
  totalRounds: number;
  wakeLockEnabled: boolean;
  lastHostMode: 'play' | 'display';
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  v: 1,
  hostName: '',
  hostColor: PLAYER_COLORS[0],
  playerSeats: [{ name: '', color: PLAYER_COLORS[1] }],
  tokenValues: [...DEFAULT_TOKEN_VALUES],
  totalRounds: DEFAULT_TOTAL_ROUNDS,
  wakeLockEnabled: true,
  lastHostMode: 'play',
};

export function pickRandomColor(
  exclude: Iterable<string> = [],
  rng?: () => number,
): string {
  const excluded = new Set(Array.from(exclude, normalizeColor));
  const pool = PLAYER_COLORS.filter((c) => !excluded.has(normalizeColor(c)));
  const candidates: readonly string[] = pool.length > 0 ? pool : PLAYER_COLORS;
  let rand: number;
  if (rng) {
    rand = Math.max(0, Math.min(0.999999, rng()));
  } else if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    rand = buf[0]! / 0x100000000;
  } else {
    rand = Math.random();
  }
  return candidates[Math.floor(rand * candidates.length)]!;
}

function createInitialPreferences(rng?: () => number): UserPreferences {
  const hostColor = pickRandomColor([], rng);
  const seatColor = pickRandomColor([hostColor], rng);
  return {
    v: 1,
    hostName: '',
    hostColor,
    playerSeats: [{ name: '', color: seatColor }],
    tokenValues: [...DEFAULT_TOKEN_VALUES],
    totalRounds: DEFAULT_TOTAL_ROUNDS,
    wakeLockEnabled: true,
    lastHostMode: 'play',
  };
}

function deduplicateSeatColors(seats: SavedSeatPref[]): SavedSeatPref[] {
  const used = new Set<string>();
  return seats.map((s) => {
    const preferred = HEX_COLOR_PATTERN.test(s.color) ? s.color : undefined;
    const color = pickUniqueColor(used, preferred);
    used.add(normalizeColor(color));
    return { ...s, color };
  });
}

function sanitizeSeat(raw: unknown, fallbackColor: string): SavedSeatPref | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const name =
    typeof obj['name'] === 'string'
      ? truncateCodePoints(obj['name'].trim(), MAX_NAME_LENGTH)
      : '';
  const color =
    typeof obj['color'] === 'string' && HEX_COLOR_PATTERN.test(obj['color'])
      ? obj['color']
      : fallbackColor;
  return { name, color };
}

function sanitizeTokens(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [...DEFAULT_TOKEN_VALUES];
  const filtered = Array.from(
    new Set(
      raw.filter(
        (n): n is number =>
          typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= MAX_TOKEN_VALUE,
      ),
    ),
  ).sort((a, b) => a - b);
  return filtered.length > 0 ? filtered.slice(0, 60) : [...DEFAULT_TOKEN_VALUES];
}

export function loadUserPreferences(
  adapter: StorageAdapter = browserStorageAdapter,
  rng?: () => number,
): UserPreferences {
  const raw = adapter.getItem(PREFERENCES_KEY);
  if (!raw) {
    const initial = createInitialPreferences(rng);
    adapter.setItem(PREFERENCES_KEY, JSON.stringify(initial));
    return initial;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('bad prefs');
    }
    const obj = parsed as Record<string, unknown>;
    if (obj['v'] !== 1) throw new Error('unsupported prefs version');
    const tokenValues = sanitizeTokens(obj['tokenValues']);
    const rawRounds = obj['totalRounds'];
    const totalRounds =
      typeof rawRounds === 'number' && Number.isInteger(rawRounds) && rawRounds >= 1
        ? Math.min(rawRounds, tokenValues.length)
        : Math.min(DEFAULT_TOTAL_ROUNDS, tokenValues.length);

    const seatsRaw = Array.isArray(obj['playerSeats']) ? obj['playerSeats'] : [];
    const playerSeats = deduplicateSeatColors(
      seatsRaw
        .slice(0, MAX_SEATS_PER_DEVICE)
        .map((s, idx) => sanitizeSeat(s, PLAYER_COLORS[(idx + 1) % PLAYER_COLORS.length]!))
        .filter((s): s is SavedSeatPref => s !== null),
    );

    const hostColor =
      typeof obj['hostColor'] === 'string' && HEX_COLOR_PATTERN.test(obj['hostColor'])
        ? obj['hostColor']
        : pickRandomColor([], rng);

    return {
      v: 1,
      hostName:
        typeof obj['hostName'] === 'string'
          ? truncateCodePoints(obj['hostName'].trim(), MAX_NAME_LENGTH)
          : '',
      hostColor,
      playerSeats:
        playerSeats.length > 0
          ? playerSeats
          : [{ name: '', color: pickRandomColor([hostColor], rng) }],
      tokenValues,
      totalRounds,
      wakeLockEnabled:
        typeof obj['wakeLockEnabled'] === 'boolean' ? obj['wakeLockEnabled'] : true,
      lastHostMode: obj['lastHostMode'] === 'display' ? 'display' : 'play',
    };
  } catch {
    adapter.removeItem(PREFERENCES_KEY);
    const initial = createInitialPreferences(rng);
    adapter.setItem(PREFERENCES_KEY, JSON.stringify(initial));
    return initial;
  }
}

export function saveUserPreferences(
  patch: Partial<Omit<UserPreferences, 'v'>>,
  adapter: StorageAdapter = browserStorageAdapter,
): UserPreferences {
  const current = loadUserPreferences(adapter);
  const nextTokens = patch.tokenValues ? sanitizeTokens(patch.tokenValues) : current.tokenValues;
  const nextRounds =
    patch.totalRounds !== undefined && Number.isInteger(patch.totalRounds) && patch.totalRounds >= 1
      ? Math.min(patch.totalRounds, nextTokens.length)
      : Math.min(current.totalRounds, nextTokens.length);
  const nextSeats = patch.playerSeats
    ? deduplicateSeatColors(
        patch.playerSeats
          .slice(0, MAX_SEATS_PER_DEVICE)
          .map((s, idx) => sanitizeSeat(s, PLAYER_COLORS[(idx + 1) % PLAYER_COLORS.length]!))
          .filter((s): s is SavedSeatPref => s !== null),
      )
    : current.playerSeats;

  const next: UserPreferences = {
    v: 1,
    hostName:
      patch.hostName !== undefined
        ? truncateCodePoints(patch.hostName.trim(), MAX_NAME_LENGTH)
        : current.hostName,
    hostColor:
      patch.hostColor !== undefined && HEX_COLOR_PATTERN.test(patch.hostColor)
        ? patch.hostColor
        : current.hostColor,
    playerSeats: nextSeats.length > 0 ? nextSeats : [{ name: '', color: PLAYER_COLORS[1] }],
    tokenValues: nextTokens,
    totalRounds: nextRounds,
    wakeLockEnabled:
      patch.wakeLockEnabled !== undefined ? Boolean(patch.wakeLockEnabled) : current.wakeLockEnabled,
    lastHostMode:
      patch.lastHostMode === 'display' || patch.lastHostMode === 'play'
        ? patch.lastHostMode
        : current.lastHostMode,
  };
  adapter.setItem(PREFERENCES_KEY, JSON.stringify(next));
  return next;
}

export function resetUserPreferences(
  adapter: StorageAdapter = browserStorageAdapter,
): void {
  adapter.removeItem(PREFERENCES_KEY);
}
