export type RoundMode =
  | 'true_false'
  | 'more_or_less'
  | 'multiple_choice'
  | 'number_line';

export type Phase =
  | 'lobby'
  | 'mode_select'
  | 'estimate'
  | 'estimate_reveal'
  | 'bet'
  | 'reveal'
  | 'finished';

export type TransportKind = 'host_local' | 'webrtc' | 'qr';

export type RemoteTransportKind = 'webrtc' | 'qr';

export const DEFAULT_TOKEN_VALUES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
export const DEFAULT_TOTAL_ROUNDS = 10;
export const MAX_SEATS_PER_DEVICE = 6;
export const MAX_PLAYERS_PER_ROOM = 24;
export const MAX_NAME_LENGTH = 32;
export const MAX_TOKEN_VALUE = 1e12;
export const MAX_PROCESSED_SEQS = 256;
export const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
export const AUTH_TOKEN_PATTERN = /^\S{8,64}$/;
export const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export const PLAYER_COLORS = [
  '#38bdf8', // sky
  '#f59e0b', // amber
  '#10b981', // emerald
  '#f43f5e', // rose
  '#a78bfa', // violet
  '#fb923c', // orange
  '#2dd4bf', // teal
  '#e879f9', // fuchsia
  '#84cc16', // lime
  '#ef4444', // red
  '#6366f1', // indigo
  '#eab308', // yellow
] as const;

export const VALID_ROUND_MODES: readonly RoundMode[] = [
  'true_false',
  'more_or_less',
  'multiple_choice',
  'number_line',
];

export const VALID_PHASES: readonly Phase[] = [
  'lobby',
  'mode_select',
  'estimate',
  'estimate_reveal',
  'bet',
  'reveal',
  'finished',
];

export const ROUND_MODE_LABELS: Record<RoundMode, string> = {
  true_false: 'True / False',
  more_or_less: 'More or Less',
  multiple_choice: 'Multiple Choice',
  number_line: 'Number Line',
};

export const MODE_CHOICES: Record<Exclude<RoundMode, 'number_line'>, { value: string; label: string }[]> = {
  true_false: [
    { value: 'TRUE', label: 'True' },
    { value: 'FALSE', label: 'False' },
  ],
  more_or_less: [
    { value: 'MORE', label: 'More' },
    { value: 'LESS', label: 'Less' },
  ],
  multiple_choice: [
    { value: 'A', label: 'A' },
    { value: 'B', label: 'B' },
    { value: 'C', label: 'C' },
    { value: 'D', label: 'D' },
  ],
};

export interface RoomConfig {
  totalRounds: number;
  tokenValues: number[];
}

export interface Device {
  id: string;
  label: string;
  transport: TransportKind;
  isHost: boolean;
  /** Once true (after Round 1 starts), a non-host device cannot add or swap seats. */
  lockedSeats: boolean;
  connected: boolean;
  lastSeenAt: number;
}

export interface Player {
  id: string;
  name: string;
  color: string;
  deviceId: string;
  usedTokens: number[];
  keptTokens: number[];
  discardedTokens: number[];
  score: number;
}

export interface EstimateEntry {
  playerId: string;
  value: number;
  display: string;
}

export interface NumberLineMarker {
  value: number;
  display: string;
  playerIds: string[];
}

export interface NumberLineSlot {
  id: string;
  label: string;
  min: number | null;
  max: number | null;
}

export interface NumberLineState {
  markers: NumberLineMarker[];
  slots: NumberLineSlot[];
}

export interface BetEntry {
  playerId: string;
  choice: string;
  token: number;
}

export interface RoundOutcome {
  playerId: string;
  choice: string;
  token: number;
  autoCorrect: boolean;
  finalCorrect: boolean;
  overridden: boolean;
  overrideNote?: string;
}

export interface RoundRecord {
  round: number;
  mode: RoundMode;
  readerPlayerId: string;
  correctAnswer: string;
  correctNumber?: number;
  estimates?: Record<string, EstimateEntry>;
  numberLine?: NumberLineState;
  outcomes: Record<string, RoundOutcome>;
}

export interface GameStanding {
  playerId: string;
  name: string;
  color: string;
  score: number;
  rank: number;
  won: boolean;
}

export interface CompletedGameRecord {
  gameNumber: number;
  finishedAt: number;
  totalRounds: number;
  standings: GameStanding[];
  history: RoundRecord[];
}

export interface TableLeaderboardEntry {
  playerId: string;
  name: string;
  color: string;
  gamesWon: number;
  gamesPlayed: number;
  totalPoints: number;
  rank: number;
  active: boolean;
}

export interface ActiveRoundState {
  mode: RoundMode | null;
  /** Captured when the round starts so mid-game seat additions don't mutate the current reader. */
  readerPlayerId: string | null;
  estimates: Record<string, EstimateEntry>;
  numberLine: NumberLineState | null;
  bets: Record<string, BetEntry>;
  correctAnswer: string | null;
  correctNumber: number | null;
  outcomes: Record<string, RoundOutcome> | null;
}

export interface RoomState {
  v: 1;
  roomId: string;
  rev: number;
  hostDeviceId: string;
  /** When true, Host is a dedicated Table Display centerpiece (no local seats, no Take Over). */
  displayOnly?: boolean;
  config: RoomConfig;
  /** 1-indexed game counter for the persistent Table. */
  gameNumber: number;
  round: number;
  /** Monotonic index tracking next reader rotation independently of later player additions. */
  readerCursor: number;
  phase: Phase;
  devices: Record<string, Device>;
  /** Private per-device authentication secrets (NEVER included in HostSnapshot). */
  deviceSecrets: Record<string, string>;
  players: Player[];
  activeRound: ActiveRoundState;
  history: RoundRecord[];
  /** Completed games played at this persistent Table. */
  completedGames: CompletedGameRecord[];
  /** Keyed by `${deviceId}:${round}:${type}` for idempotent replay protection. */
  processedSeqs: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Transport-Agnostic Batched RPC Envelopes
// ---------------------------------------------------------------------------

export interface JoinDevicePlayerInput {
  id?: string;
  name: string;
  color: string;
}

export interface JoinDeviceRpc {
  v: 1;
  roomId: string;
  deviceId: string;
  seq: number;
  authToken?: string;
  type: 'JOIN_DEVICE';
  transport: RemoteTransportKind;
  label: string;
  players: JoinDevicePlayerInput[];
  /** Set true only when JOIN_DEVICE carries an intentional profile edit rather than reconnect metadata. */
  profileUpdate?: boolean;
}

export interface SubmitEstimatesRpc {
  v: 1;
  roomId: string;
  deviceId: string;
  gameNumber?: number;
  round: number;
  seq: number;
  authToken?: string;
  type: 'SUBMIT_ESTIMATES';
  entries: EstimateEntry[];
}

export interface SubmitBetsRpc {
  v: 1;
  roomId: string;
  deviceId: string;
  gameNumber?: number;
  round: number;
  seq: number;
  authToken?: string;
  type: 'SUBMIT_BETS';
  entries: BetEntry[];
}

export interface UpdateProfileRpc {
  v: 1;
  roomId: string;
  deviceId: string;
  seq: number;
  authToken?: string;
  type: 'UPDATE_PROFILE';
  players: Array<{ id: string; name: string; color: string }>;
}

export type ClientRpc =
  | JoinDeviceRpc
  | UpdateProfileRpc
  | SubmitEstimatesRpc
  | SubmitBetsRpc;

export interface SnapshotPlayer {
  id: string;
  name: string;
  color: string;
  deviceId: string;
  usedTokens: number[];
  score: number;
}

export interface SnapshotReveal {
  correctAnswer: string;
  correctNumber?: number;
  outcomes: Record<string, { choice: string; token: number; correct: boolean; overridden: boolean }>;
}

/**
 * Authoritative Host -> Client snapshot.
 * Strictly masks estimates during `estimate` and confidence token values during `bet`
 * (exposing `lockedPlayerIds` and, during `bet` only, `lockedChoices`). Never leaks `deviceSecrets`.
 */
export interface HostSnapshot {
  v: 1;
  roomId: string;
  rev: number;
  gameNumber?: number;
  tableWins?: Record<string, number>;
  round: number;
  phase: Phase;
  mode: RoundMode | null;
  config: RoomConfig;
  readerPlayerId: string | null;
  players: SnapshotPlayer[];
  lockedPlayerIds: string[];
  lockedChoices?: Record<string, string>;
  numberLine: NumberLineState | null;
  reveal: SnapshotReveal | null;
}

export interface RpcResult {
  state: RoomState;
  accepted: boolean;
  duplicate?: boolean;
  error?: string;
}

export const FRIENDSHIP_OVERRIDE_MESSAGE =
  'Need to correct a mistake? Keeping a friendship might be more important than sticking to the rules.';

export function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function seqKeyTier(
  key: string,
  activeDevices: Record<string, unknown>,
  currentRound: number,
): number {
  const [deviceId, roundOrSeat, rpcType] = key.split(':');
  const isActive = hasOwn(activeDevices, deviceId!);
  if (rpcType === 'PROFILE_WRITE' || roundOrSeat === '0') return isActive ? 2 : 1;
  if (isActive && currentRound > 0 && roundOrSeat === String(currentRound)) return 3;
  return 0;
}

/**
 * Caps processedSeqs to MAX_PROCESSED_SEQS while protecting current-round
 * watermarks and active-device JOIN_DEVICE / PROFILE_WRITE replay keys ahead
 * of removed-device room-level keys and past rounds (oldest-first within each tier).
 */
export function pruneProcessedSeqs(
  processedSeqs: Record<string, number>,
  activeDevices: Record<string, unknown>,
  currentRound: number,
  protectedKeys?: ReadonlySet<string>,
): Record<string, number> {
  const next: Record<string, number> = Object.create(null);
  const priorKeys: string[] = [];
  for (const [k, v] of Object.entries(processedSeqs)) {
    next[k] = v;
    if (!protectedKeys?.has(k)) priorKeys.push(k);
  }
  const excess = Object.keys(next).length - MAX_PROCESSED_SEQS;
  if (excess > 0) {
    const evictOrder = priorKeys
      .map((k, idx) => ({ k, idx, tier: seqKeyTier(k, activeDevices, currentRound) }))
      .sort((a, b) => a.tier - b.tier || a.idx - b.idx);
    const evictCount = Math.min(excess, evictOrder.length);
    for (let i = 0; i < evictCount; i++) {
      delete next[evictOrder[i]!.k];
    }
  }
  return next;
}

export function isSafeId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    SAFE_ID_PATTERN.test(id) &&
    id !== '__proto__' &&
    id !== 'constructor' &&
    id !== 'prototype'
  );
}

export function isValidAuthToken(token: unknown): token is string {
  return typeof token === 'string' && AUTH_TOKEN_PATTERN.test(token);
}

/**
 * Truncates a string on Unicode code-point boundaries without splitting emoji surrogate pairs.
 */
export function truncateCodePoints(str: string, maxUtf16Len: number): string {
  let out = '';
  for (const cp of str) {
    if (out.length + cp.length > maxUtf16Len) break;
    out += cp;
  }
  return out;
}
