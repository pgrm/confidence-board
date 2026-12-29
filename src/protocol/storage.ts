import type {
  HostSnapshot,
  RemoteTransportKind,
  RoomState,
  RoundMode,
} from '../engine/types';

const HOST_STATE_KEY = 'cb_host_state_v1';
const PLAYER_SESSION_KEY = 'cb_player_session_v1';
const THEME_KEY = 'cb_theme_v1';

export interface PlayerSeatDraft {
  id: string;
  name: string;
  color: string;
}

export interface PlayerSession {
  v: 1;
  deviceId: string;
  deviceLabel: string;
  roomId: string;
  transport: RemoteTransportKind;
  joined: boolean;
  seq: number;
  seats: PlayerSeatDraft[];
  snapshot: HostSnapshot | null;
  /** Locally tracked used tokens per seat from committed prior rounds or HostSnapshot */
  localUsedTokens: Record<string, number[]>;
  /** Pending (editable) token picks for the current round before Host sync confirms them */
  pendingBetTokens?: { round: number; byPlayerId: Record<string, number> };
  /** Local fallback mode/round when skipping optional Host->Player sync QRs */
  manualRound: number;
  manualMode: RoundMode;
  manualPhase: 'estimate' | 'bet';
  /** Saved theme preference */
}

export function saveHostState(state: RoomState): void {
  try {
    localStorage.setItem(HOST_STATE_KEY, JSON.stringify(state));
  } catch {
    // Storage quota or private browsing; fail silently
  }
}

export function loadHostState(): RoomState | null {
  try {
    const raw = localStorage.getItem(HOST_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as RoomState;
    if (parsed && parsed.v === 1 && typeof parsed.roomId === 'string' && Array.isArray(parsed.players)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearHostState(): void {
  try {
    localStorage.removeItem(HOST_STATE_KEY);
  } catch {
    // ignore
  }
}

export function savePlayerSession(session: PlayerSession): void {
  try {
    localStorage.setItem(PLAYER_SESSION_KEY, JSON.stringify(session));
  } catch {
    // ignore
  }
}

export function loadPlayerSession(): PlayerSession | null {
  try {
    const raw = localStorage.getItem(PLAYER_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PlayerSession;
    if (parsed && parsed.v === 1 && typeof parsed.deviceId === 'string' && Array.isArray(parsed.seats)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearPlayerSession(): void {
  try {
    localStorage.removeItem(PLAYER_SESSION_KEY);
  } catch {
    // ignore
  }
}

export type ThemePreference = 'system' | 'light' | 'dark';

export function loadThemePreference(): ThemePreference {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    // ignore
  }
  return 'system';
}

export function saveThemePreference(theme: ThemePreference): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // ignore
  }
}
