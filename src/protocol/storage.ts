import {
  HEX_COLOR_PATTERN,
  MAX_NAME_LENGTH,
  MAX_PROCESSED_SEQS,
  MAX_SEATS_PER_DEVICE,
  VALID_PHASES,
  VALID_ROUND_MODES,
  isSafeId,
  pruneProcessedSeqs,
  type HostSnapshot,
  type RemoteTransportKind,
  type RoomState,
  type RoundMode,
} from '../engine/types';
import { isHostSnapshot } from './qrCodec';

const BASE_HOST_STATE_KEY = 'cb_host_state_v1';
const BASE_PLAYER_SESSION_KEY = 'cb_player_session_v1';
const BASE_THEME_KEY = 'cb_theme_v1';

const PREVIEW_PR_RE = /^[1-9]\d*$/;
const PREVIEW_SHA_RE = /^[0-9a-f]{7,40}$/i;
const MAX_LEGACY_PROCESSED_SEQS = 4096;

export function parsePreviewPrNumber(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return PREVIEW_PR_RE.test(trimmed) ? trimmed : null;
}

export function getPreviewPrNumber(): string | null {
  return parsePreviewPrNumber(import.meta.env.VITE_PREVIEW_PR);
}

export function getPreviewSha(): string | null {
  const raw = import.meta.env.VITE_PREVIEW_SHA;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return PREVIEW_SHA_RE.test(trimmed) ? trimmed.slice(0, 7).toLowerCase() : null;
}

export function resolveStorageKeys(previewPr?: string | null): {
  hostStateKey: string;
  playerSessionKey: string;
  themeKey: string;
} {
  const validPr = parsePreviewPrNumber(previewPr);
  const prefix = validPr ? `pr${validPr}:` : '';
  return {
    hostStateKey: `${prefix}${BASE_HOST_STATE_KEY}`,
    playerSessionKey: `${prefix}${BASE_PLAYER_SESSION_KEY}`,
    themeKey: BASE_THEME_KEY,
  };
}

const resolvedKeys = resolveStorageKeys(getPreviewPrNumber());

export const HOST_STATE_KEY = resolvedKeys.hostStateKey;
export const PLAYER_SESSION_KEY = resolvedKeys.playerSessionKey;
export const THEME_KEY = resolvedKeys.themeKey;

export interface StorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const browserStorageAdapter: StorageAdapter = {
  getItem(key) {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  },
  setItem(key, value) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
    } catch {
      // Storage quota or private browsing; fail silently
    }
  },
  removeItem(key) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
    } catch {
      // ignore
    }
  },
};

export interface PlayerSeatDraft {
  id: string;
  name: string;
  color: string;
}

export interface PlayerSession {
  v: 1;
  deviceId: string;
  /** Per-device authentication token sent on RPCs to block cross-device spoofing. */
  authToken?: string;
  deviceLabel: string;
  roomId: string;
  transport: RemoteTransportKind;
  joined: boolean;
  seq: number;
  seats: PlayerSeatDraft[];
  snapshot: HostSnapshot | null;
  /** Locally tracked used tokens per seat from committed prior rounds or HostSnapshot */
  localUsedTokens: Record<string, number[]>;
  /** Pending (editable) token picks for the current round before round advances */
  pendingBetTokens?: { round: number; byPlayerId: Record<string, number> };
  /** Explicit offline manual override when skipping Host->Player sync QRs */
  manualOverrideActive?: boolean;
  /** Tracks whether the Host has ever registered a seat for this device in this room */
  wasRegisteredOnHost?: boolean;
  manualRound: number;
  manualMode: RoundMode;
  manualPhase: 'estimate' | 'bet';
}

const PHASE_SET = new Set<string>(VALID_PHASES);
const MODE_SET = new Set<string>(VALID_ROUND_MODES);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isValidConfig(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  return (
    typeof v['totalRounds'] === 'number' &&
    Number.isInteger(v['totalRounds']) &&
    v['totalRounds'] >= 1 &&
    Array.isArray(v['tokenValues']) &&
    v['tokenValues'].length >= 1 &&
    v['tokenValues'].every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
  );
}

function validateRoomState(v: unknown, maxProcessedSeqs: number): v is RoomState {
  if (!isPlainObject(v)) return false;
  if (v['v'] !== 1) return false;
  if (typeof v['roomId'] !== 'string' || !v['roomId']) return false;
  if (typeof v['rev'] !== 'number' || !Number.isSafeInteger(v['rev']) || v['rev'] < 1) return false;
  if (!isSafeId(v['hostDeviceId'])) return false;
  if (v['displayOnly'] !== undefined && typeof v['displayOnly'] !== 'boolean') return false;
  if (
    v['gameNumber'] !== undefined &&
    (typeof v['gameNumber'] !== 'number' || !Number.isSafeInteger(v['gameNumber']) || v['gameNumber'] < 1)
  ) {
    return false;
  }
  if (v['completedGames'] !== undefined) {
    if (!Array.isArray(v['completedGames'])) return false;
    for (const g of v['completedGames']) {
      if (
        !isPlainObject(g) ||
        typeof g['gameNumber'] !== 'number' ||
        !Number.isSafeInteger(g['gameNumber']) ||
        g['gameNumber'] < 1 ||
        typeof g['finishedAt'] !== 'number' ||
        !Number.isFinite(g['finishedAt']) ||
        typeof g['totalRounds'] !== 'number' ||
        !Number.isSafeInteger(g['totalRounds']) ||
        g['totalRounds'] < 1 ||
        !Array.isArray(g['standings']) ||
        !Array.isArray(g['history'])
      ) {
        return false;
      }
      for (const s of g['standings']) {
        if (
          !isPlainObject(s) ||
          !isSafeId(s['playerId']) ||
          typeof s['name'] !== 'string' ||
          typeof s['color'] !== 'string' ||
          typeof s['score'] !== 'number' ||
          !Number.isFinite(s['score']) ||
          typeof s['rank'] !== 'number' ||
          !Number.isSafeInteger(s['rank']) ||
          s['rank'] < 1 ||
          typeof s['won'] !== 'boolean'
        ) {
          return false;
        }
      }
    }
  }
  if (typeof v['round'] !== 'number' || !Number.isSafeInteger(v['round']) || v['round'] < 0) return false;
  if (typeof v['phase'] !== 'string' || !PHASE_SET.has(v['phase'])) return false;
  if (!isValidConfig(v['config'])) return false;

  if (!isPlainObject(v['devices'])) return false;
  if (!Object.prototype.hasOwnProperty.call(v['devices'], v['hostDeviceId'])) return false;
  for (const [id, dev] of Object.entries(v['devices'])) {
    if (!isSafeId(id) || !isPlainObject(dev) || typeof dev['isHost'] !== 'boolean') return false;
  }

  if (v['deviceSecrets'] !== undefined) {
    if (!isPlainObject(v['deviceSecrets'])) return false;
    for (const [id, sec] of Object.entries(v['deviceSecrets'])) {
      if (!isSafeId(id) || typeof sec !== 'string') return false;
    }
  }

  if (!Array.isArray(v['players'])) return false;
  const allowEmptyLobby = v['displayOnly'] === true && v['phase'] === 'lobby';
  if (v['players'].length === 0 && !allowEmptyLobby) return false;
  for (const p of v['players']) {
    if (
      !isPlainObject(p) ||
      !isSafeId(p['id']) ||
      typeof p['name'] !== 'string' ||
      typeof p['color'] !== 'string' ||
      !isSafeId(p['deviceId']) ||
      (v['displayOnly'] === true && p['deviceId'] === v['hostDeviceId']) ||
      !Array.isArray(p['usedTokens']) ||
      !Array.isArray(p['keptTokens']) ||
      !Array.isArray(p['discardedTokens']) ||
      typeof p['score'] !== 'number' ||
      !Number.isFinite(p['score'])
    ) {
      return false;
    }
  }

  if (!isPlainObject(v['activeRound'])) return false;
  const ar = v['activeRound'];
  if (!isPlainObject(ar['estimates']) || !isPlainObject(ar['bets'])) return false;
  if (!Array.isArray(v['history'])) return false;
  if (!isPlainObject(v['processedSeqs'])) return false;
  const seqValues = Object.values(v['processedSeqs']);
  if (
    seqValues.length > maxProcessedSeqs ||
    !seqValues.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
  ) {
    return false;
  }
  return true;
}

export function isValidRoomState(v: unknown): v is RoomState {
  return validateRoomState(v, MAX_PROCESSED_SEQS);
}

export function isValidSnapshot(v: unknown): v is HostSnapshot {
  return isHostSnapshot(v);
}

export function isValidPlayerSession(v: unknown): v is PlayerSession {
  if (!isPlainObject(v)) return false;
  if (v['v'] !== 1) return false;
  if (!isSafeId(v['deviceId'])) return false;
  if (v['authToken'] !== undefined && typeof v['authToken'] !== 'string') return false;
  if (typeof v['roomId'] !== 'string') return false;
  if (v['transport'] !== 'webrtc' && v['transport'] !== 'qr') return false;
  if (typeof v['joined'] !== 'boolean') return false;
  if (typeof v['seq'] !== 'number' || !Number.isSafeInteger(v['seq']) || v['seq'] < 1) return false;
  if (!Array.isArray(v['seats']) || v['seats'].length === 0 || v['seats'].length > MAX_SEATS_PER_DEVICE) {
    return false;
  }
  for (const s of v['seats']) {
    if (
      !isPlainObject(s) ||
      !isSafeId(s['id']) ||
      typeof s['name'] !== 'string' ||
      s['name'].length > MAX_NAME_LENGTH ||
      typeof s['color'] !== 'string' ||
      !HEX_COLOR_PATTERN.test(s['color'])
    ) {
      return false;
    }
  }
  if (v['snapshot'] !== null && !isValidSnapshot(v['snapshot'])) return false;
  if (!isPlainObject(v['localUsedTokens'])) return false;
  for (const [pid, list] of Object.entries(v['localUsedTokens'])) {
    if (
      !isSafeId(pid) ||
      !Array.isArray(list) ||
      !list.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
    ) {
      return false;
    }
  }
  if (v['pendingBetTokens'] !== undefined) {
    const pbt = v['pendingBetTokens'];
    if (
      !isPlainObject(pbt) ||
      typeof pbt['round'] !== 'number' ||
      !Number.isSafeInteger(pbt['round']) ||
      pbt['round'] < 1 ||
      !isPlainObject(pbt['byPlayerId'])
    ) {
      return false;
    }
    for (const [pid, tok] of Object.entries(pbt['byPlayerId'])) {
      if (!isSafeId(pid) || typeof tok !== 'number' || !Number.isFinite(tok) || tok <= 0) {
        return false;
      }
    }
  }
  if (v['manualOverrideActive'] !== undefined && typeof v['manualOverrideActive'] !== 'boolean') {
    return false;
  }
  if (v['wasRegisteredOnHost'] !== undefined && typeof v['wasRegisteredOnHost'] !== 'boolean') {
    return false;
  }
  if (typeof v['manualRound'] !== 'number' || !Number.isSafeInteger(v['manualRound']) || v['manualRound'] < 1) {
    return false;
  }
  if (typeof v['manualMode'] !== 'string' || !MODE_SET.has(v['manualMode'])) return false;
  if (v['manualPhase'] !== 'estimate' && v['manualPhase'] !== 'bet') return false;
  return true;
}

export interface LoadResult<T> {
  value: T | null;
  corruptCleared: boolean;
}

export function loadHostStateResult(adapter: StorageAdapter = browserStorageAdapter): LoadResult<RoomState> {
  const raw = adapter.getItem(HOST_STATE_KEY);
  if (!raw) return { value: null, corruptCleared: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (validateRoomState(parsed, MAX_LEGACY_PROCESSED_SEQS)) {
      const needsSeqMigration = Object.keys(parsed.processedSeqs).length > MAX_PROCESSED_SEQS;
      const processedSeqs = needsSeqMigration
        ? pruneProcessedSeqs(parsed.processedSeqs, parsed.devices, parsed.round)
        : parsed.processedSeqs;
      // Backfill fields added after initial MVP schema
      const normalized: RoomState = {
        ...parsed,
        processedSeqs,
        displayOnly: Boolean(parsed.displayOnly),
        gameNumber:
          typeof parsed.gameNumber === 'number' &&
          Number.isSafeInteger(parsed.gameNumber) &&
          parsed.gameNumber >= 1
            ? parsed.gameNumber
            : 1,
        completedGames: Array.isArray(parsed.completedGames) ? parsed.completedGames : [],
        readerCursor:
          typeof parsed.readerCursor === 'number' &&
          Number.isSafeInteger(parsed.readerCursor) &&
          parsed.readerCursor >= 0
            ? parsed.readerCursor
            : Math.max(0, parsed.round - 1),
        deviceSecrets: isPlainObject(parsed.deviceSecrets) ? parsed.deviceSecrets : {},
      };
      if (needsSeqMigration) {
        try {
          saveHostState(normalized, adapter);
        } catch {
          // Keep the migrated room recoverable in memory if storage is read-only or full
        }
      }
      return { value: normalized, corruptCleared: false };
    }
  } catch {
    // fall through to quarantine clear
  }
  adapter.removeItem(HOST_STATE_KEY);
  return { value: null, corruptCleared: true };
}

export function saveHostState(state: RoomState, adapter: StorageAdapter = browserStorageAdapter): void {
  adapter.setItem(HOST_STATE_KEY, JSON.stringify(state));
}

export function loadHostState(adapter: StorageAdapter = browserStorageAdapter): RoomState | null {
  return loadHostStateResult(adapter).value;
}

export function clearHostState(adapter: StorageAdapter = browserStorageAdapter): void {
  adapter.removeItem(HOST_STATE_KEY);
}

export function loadPlayerSessionResult(adapter: StorageAdapter = browserStorageAdapter): LoadResult<PlayerSession> {
  const raw = adapter.getItem(PLAYER_SESSION_KEY);
  if (!raw) return { value: null, corruptCleared: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isValidPlayerSession(parsed)) {
      return { value: parsed, corruptCleared: false };
    }
  } catch {
    // fall through to quarantine clear
  }
  adapter.removeItem(PLAYER_SESSION_KEY);
  return { value: null, corruptCleared: true };
}

export function savePlayerSession(session: PlayerSession, adapter: StorageAdapter = browserStorageAdapter): void {
  adapter.setItem(PLAYER_SESSION_KEY, JSON.stringify(session));
}

export function loadPlayerSession(adapter: StorageAdapter = browserStorageAdapter): PlayerSession | null {
  return loadPlayerSessionResult(adapter).value;
}

export function clearPlayerSession(adapter: StorageAdapter = browserStorageAdapter): void {
  adapter.removeItem(PLAYER_SESSION_KEY);
}

export type ThemePreference = 'system' | 'light' | 'dark';

export function loadThemePreference(adapter: StorageAdapter = browserStorageAdapter): ThemePreference {
  const v = adapter.getItem(THEME_KEY);
  if (v === 'light' || v === 'dark' || v === 'system') return v;
  return 'system';
}

export function saveThemePreference(theme: ThemePreference, adapter: StorageAdapter = browserStorageAdapter): void {
  adapter.setItem(THEME_KEY, theme);
}
