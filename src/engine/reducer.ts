import {
  DEFAULT_TOKEN_VALUES,
  DEFAULT_TOTAL_ROUNDS,
  FRIENDSHIP_OVERRIDE_MESSAGE,
  HEX_COLOR_PATTERN,
  MAX_NAME_LENGTH,
  MAX_PLAYERS_PER_ROOM,
  MAX_PROCESSED_SEQS,
  MAX_SEATS_PER_DEVICE,
  MAX_TOKEN_VALUE,
  MODE_CHOICES,
  PLAYER_COLORS,
  hasOwn,
  isSafeId,
  isValidAuthToken,
  truncateCodePoints,
  type ActiveRoundState,
  type BetEntry,
  type ClientRpc,
  type CompletedGameRecord,
  type Device,
  type EstimateEntry,
  type GameStanding,
  type HostSnapshot,
  type Player,
  type RemoteTransportKind,
  type RoomConfig,
  type RoomState,
  type RoundMode,
  type RoundRecord,
  type RpcResult,
  type TableLeaderboardEntry,
} from './types';
import { buildNumberLine, evaluateRoundOutcomes } from './scoring';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export { MAX_PROCESSED_SEQS };

function recordProcessedSeq(
  processedSeqs: Record<string, number>,
  dedupeKey: string,
  seq: number,
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [k, v] of Object.entries(processedSeqs)) {
    if (k !== dedupeKey && hasOwn(processedSeqs, k)) {
      next[k] = v;
    }
  }
  next[dedupeKey] = seq;
  const keys = Object.keys(next);
  if (keys.length > MAX_PROCESSED_SEQS) {
    let excess = keys.length - MAX_PROCESSED_SEQS;
    // Evict oldest round-scoped keys first so JOIN_DEVICE (round 0) replay protection survives
    for (const k of keys) {
      if (excess <= 0) break;
      if (k !== dedupeKey && !k.endsWith(':0:JOIN_DEVICE')) {
        delete next[k];
        excess -= 1;
      }
    }
    if (excess > 0) {
      for (const k of Object.keys(next)) {
        if (excess <= 0) break;
        if (k !== dedupeKey) {
          delete next[k];
          excess -= 1;
        }
      }
    }
  }
  return next;
}

export function randomId(prefix: string, length = 8): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CROCKFORD_ALPHABET[bytes[i]! % CROCKFORD_ALPHABET.length];
  }
  return prefix ? `${prefix}_${out}` : out;
}

export function generateAuthToken(): string {
  return randomId('t', 24);
}

export function generateRoomCode(): string {
  return randomId('', 6);
}

function emptyActiveRound(readerPlayerId: string | null = null): ActiveRoundState {
  return {
    mode: null,
    readerPlayerId,
    estimates: {},
    numberLine: null,
    bets: {},
    correctAnswer: null,
    correctNumber: null,
    outcomes: null,
  };
}

function bumpRev(state: RoomState): RoomState {
  return { ...state, rev: state.rev + 1 };
}

function sanitizeColor(color: unknown, fallback: string): string {
  return typeof color === 'string' && HEX_COLOR_PATTERN.test(color) ? color : fallback;
}

function sanitizeName(name: unknown, fallback: string): string {
  if (typeof name !== 'string') return fallback;
  const trimmed = truncateCodePoints(name.trim(), MAX_NAME_LENGTH).trim();
  return trimmed || fallback;
}

function validateBetChoice(state: RoomState, choice: string): { valid: boolean; normalized: string; error?: string } {
  const normChoice = choice.trim().toUpperCase();
  if (!normChoice) {
    return { valid: false, normalized: normChoice, error: 'Missing answer choice.' };
  }
  const activeMode = state.activeRound.mode;
  if (!activeMode) {
    return { valid: false, normalized: normChoice, error: 'No active round mode selected.' };
  }
  const validChoices =
    activeMode === 'number_line'
      ? new Set((state.activeRound.numberLine?.slots ?? []).map((s) => s.id.toUpperCase()))
      : new Set(MODE_CHOICES[activeMode].map((c) => c.value.toUpperCase()));
  if (!validChoices.has(normChoice)) {
    return {
      valid: false,
      normalized: normChoice,
      error: `Invalid choice "${choice}" for ${activeMode.replace('_', ' ')}.`,
    };
  }
  return { valid: true, normalized: normChoice };
}

function resolveRoomConfig(config?: Partial<RoomConfig>): RoomConfig {
  const tokenValues = config?.tokenValues?.length
    ? Array.from(
        new Set(
          config.tokenValues.filter((n) => Number.isFinite(n) && n > 0 && n <= MAX_TOKEN_VALUE),
        ),
      ).sort((a, b) => a - b)
    : [...DEFAULT_TOKEN_VALUES];
  const effectiveTokens = tokenValues.length > 0 ? tokenValues : [...DEFAULT_TOKEN_VALUES];
  const totalRounds =
    config?.totalRounds && config.totalRounds > 0
      ? Math.min(config.totalRounds, effectiveTokens.length)
      : Math.min(DEFAULT_TOTAL_ROUNDS, effectiveTokens.length);
  return { totalRounds, tokenValues: effectiveTokens };
}

export function createInitialRoom(
  hostName: string,
  hostColor: string = PLAYER_COLORS[0],
  config?: Partial<RoomConfig>,
  now: number = Date.now(),
  idGen: (prefix: string, len?: number) => string = randomId,
): RoomState {
  const roomId = idGen('', 6);
  const hostDeviceId = idGen('d', 6);
  const hostPlayerId = idGen('p', 6);
  const resolvedConfig = resolveRoomConfig(config);

  const hostDevice: Device = {
    id: hostDeviceId,
    label: 'Host Phone',
    transport: 'host_local',
    isHost: true,
    lockedSeats: false,
    connected: true,
    lastSeenAt: now,
  };

  const hostPlayer: Player = {
    id: hostPlayerId,
    name: sanitizeName(hostName, 'Host'),
    color: sanitizeColor(hostColor, PLAYER_COLORS[0]),
    deviceId: hostDeviceId,
    usedTokens: [],
    keptTokens: [],
    discardedTokens: [],
    score: 0,
  };

  return {
    v: 1,
    roomId,
    rev: 1,
    hostDeviceId,
    displayOnly: false,
    config: resolvedConfig,
    gameNumber: 1,
    round: 0,
    readerCursor: 0,
    phase: 'lobby',
    devices: { [hostDeviceId]: hostDevice },
    deviceSecrets: {},
    players: [hostPlayer],
    activeRound: emptyActiveRound(null),
    history: [],
    completedGames: [],
    processedSeqs: {},
  };
}

/**
 * Creates a dedicated Table Display Only room (e.g., iPad in center of table).
 * Permanently disallows local Host seats and Take Over actions.
 */
export function createDisplayOnlyRoom(
  config?: Partial<RoomConfig>,
  now: number = Date.now(),
  idGen: (prefix: string, len?: number) => string = randomId,
): RoomState {
  const roomId = idGen('', 6);
  const hostDeviceId = idGen('d', 6);
  const resolvedConfig = resolveRoomConfig(config);

  const hostDevice: Device = {
    id: hostDeviceId,
    label: 'Table Display',
    transport: 'host_local',
    isHost: true,
    lockedSeats: true,
    connected: true,
    lastSeenAt: now,
  };

  return {
    v: 1,
    roomId,
    rev: 1,
    hostDeviceId,
    displayOnly: true,
    config: resolvedConfig,
    gameNumber: 1,
    round: 0,
    readerCursor: 0,
    phase: 'lobby',
    devices: { [hostDeviceId]: hostDevice },
    deviceSecrets: {},
    players: [],
    activeRound: emptyActiveRound(null),
    history: [],
    completedGames: [],
    processedSeqs: {},
  };
}

export function getReaderPlayerId(state: RoomState): string | null {
  if (state.phase === 'lobby' || state.phase === 'finished' || state.players.length === 0) {
    return null;
  }
  if (state.activeRound.readerPlayerId) {
    return state.activeRound.readerPlayerId;
  }
  return state.players[state.readerCursor % state.players.length]?.id ?? null;
}

export function getAvailableTokens(player: Player, config: RoomConfig): number[] {
  const used = new Set(player.usedTokens);
  return config.tokenValues.filter((v) => !used.has(v));
}

export function updateRoomConfig(state: RoomState, patch: Partial<RoomConfig>): RoomState {
  if (state.phase !== 'lobby') return state;
  const tokenValues = patch.tokenValues
    ? Array.from(
        new Set(
          patch.tokenValues.filter((n) => Number.isFinite(n) && n > 0 && n <= MAX_TOKEN_VALUE),
        ),
      ).sort((a, b) => a - b)
    : state.config.tokenValues;
  if (tokenValues.length === 0) return state;

  const requestedRounds = patch.totalRounds ?? state.config.totalRounds;
  const totalRounds = Math.max(1, Math.min(requestedRounds, tokenValues.length));

  return bumpRev({
    ...state,
    config: { totalRounds, tokenValues },
  });
}

/**
 * Host can add local pass-and-play seats both in Lobby AND anytime mid-game.
 * Does NOT change the current round's captured `readerPlayerId`.
 */
export function addHostLocalPlayer(
  state: RoomState,
  name: string,
  color?: string,
  idGen: (prefix: string, len?: number) => string = randomId,
): RoomState {
  if (state.displayOnly) return state;
  if (state.players.length >= MAX_PLAYERS_PER_ROOM) return state;
  const cleanName =
    typeof name === 'string' ? truncateCodePoints(name.trim(), MAX_NAME_LENGTH).trim() : '';
  if (!cleanName) return state;
  const fallbackColor = PLAYER_COLORS[state.players.length % PLAYER_COLORS.length]!;
  const player: Player = {
    id: idGen('p', 6),
    name: cleanName,
    color: sanitizeColor(color, fallbackColor),
    deviceId: state.hostDeviceId,
    usedTokens: [],
    keptTokens: [],
    discardedTokens: [],
    score: 0,
  };
  return bumpRev({
    ...state,
    players: [...state.players, player],
  });
}

export function removeHostLocalPlayer(state: RoomState, playerId: string): RoomState {
  if (state.displayOnly) return state;
  if (state.phase !== 'lobby') return state;
  if (state.players.length <= 1) return state;
  const target = state.players.find((p) => p.id === playerId);
  if (!target || target.deviceId !== state.hostDeviceId) return state;
  return bumpRev({
    ...state,
    players: state.players.filter((p) => p.id !== playerId),
  });
}

/**
 * Removes any player seat while in the Table Lobby (e.g., someone leaves between games).
 * Cleans up non-host device entries that hold 0 remaining seats.
 */
export function removePlayerInLobby(state: RoomState, playerId: string): RoomState {
  if (state.phase !== 'lobby') return state;
  const target = state.players.find((p) => p.id === playerId);
  if (!target) return state;
  if (!state.displayOnly && state.players.length <= 1) return state;
  const nextPlayers = state.players.filter((p) => p.id !== playerId);
  const nextDevices = { ...state.devices };
  const nextSecrets = { ...state.deviceSecrets };
  if (
    target.deviceId !== state.hostDeviceId &&
    !nextPlayers.some((p) => p.deviceId === target.deviceId)
  ) {
    delete nextDevices[target.deviceId];
    delete nextSecrets[target.deviceId];
  }
  return bumpRev({
    ...state,
    players: nextPlayers,
    devices: nextDevices,
    deviceSecrets: nextSecrets,
  });
}

/**
 * Standard competition ranking (1, 1, 3) for a single game's final standings.
 */
export function computeCompetitionStandings(players: Player[]): GameStanding[] {
  const ordered = [...players].sort(
    (a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const standings: GameStanding[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const p = ordered[i]!;
    const prev = i > 0 ? standings[i - 1] : undefined;
    const rank = prev && prev.score === p.score ? prev.rank : i + 1;
    standings.push({
      playerId: p.id,
      name: p.name,
      color: p.color,
      score: p.score,
      rank,
      won: rank === 1,
    });
  }
  return standings;
}

/**
 * Aggregates cumulative wins, games played, and total points across completed games at a Table.
 */
export function computeTableLeaderboard(
  players: Player[],
  completedGames: CompletedGameRecord[],
): TableLeaderboardEntry[] {
  const byId = new Map<string, Omit<TableLeaderboardEntry, 'rank'>>();
  const activeIds = new Set(players.map((p) => p.id));

  for (const p of players) {
    byId.set(p.id, {
      playerId: p.id,
      name: p.name,
      color: p.color,
      gamesWon: 0,
      gamesPlayed: 0,
      totalPoints: 0,
      active: true,
    });
  }

  for (const game of completedGames) {
    for (const s of game.standings) {
      const existing = byId.get(s.playerId);
      if (existing) {
        existing.gamesPlayed += 1;
        existing.totalPoints += s.score;
        if (s.won) existing.gamesWon += 1;
      } else {
        byId.set(s.playerId, {
          playerId: s.playerId,
          name: s.name,
          color: s.color,
          gamesWon: s.won ? 1 : 0,
          gamesPlayed: 1,
          totalPoints: s.score,
          active: activeIds.has(s.playerId),
        });
      }
    }
  }

  const sorted = Array.from(byId.values()).sort(
    (a, b) =>
      b.gamesWon - a.gamesWon ||
      b.totalPoints - a.totalPoints ||
      a.name.localeCompare(b.name) ||
      a.playerId.localeCompare(b.playerId),
  );

  const ranked: TableLeaderboardEntry[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]!;
    const prev = i > 0 ? ranked[i - 1] : undefined;
    const sameTie =
      prev && prev.gamesWon === entry.gamesWon && prev.totalPoints === entry.totalPoints;
    ranked.push({
      ...entry,
      rank: sameTie ? prev.rank : i + 1,
    });
  }
  return ranked;
}

function resetPlayersForNewGame(players: Player[]): Player[] {
  return players.map((p) => ({
    ...p,
    usedTokens: [],
    keptTokens: [],
    discardedTokens: [],
    score: 0,
  }));
}

/**
 * Starts the next game at the same persistent Table while keeping all players & live Wi-Fi connected.
 */
export function startNextGame(state: RoomState): RoomState {
  if (state.phase !== 'finished' || state.players.length === 0) return state;
  const nextPlayers = resetPlayersForNewGame(state.players);
  const nextCursor = (state.readerCursor + 1) % nextPlayers.length;
  const nextReaderId = nextPlayers[nextCursor]?.id ?? null;
  return bumpRev({
    ...state,
    gameNumber: (state.gameNumber || 1) + 1,
    round: 1,
    readerCursor: nextCursor,
    phase: 'mode_select',
    players: nextPlayers,
    history: [],
    activeRound: emptyActiveRound(nextReaderId),
  });
}

/**
 * Returns a finished Table back to Lobby so seats can be added/removed/changed before the next game,
 * while keeping completedGames history and connected Live Wi-Fi devices intact.
 */
export function returnToTableLobby(state: RoomState): RoomState {
  if (state.phase !== 'finished') return state;
  const nextDevices: Record<string, Device> = {};
  for (const [id, dev] of Object.entries(state.devices)) {
    nextDevices[id] = dev.isHost ? dev : { ...dev, lockedSeats: false };
  }
  return bumpRev({
    ...state,
    gameNumber: (state.gameNumber || 1) + 1,
    round: 0,
    phase: 'lobby',
    devices: nextDevices,
    players: resetPlayersForNewGame(state.players),
    history: [],
    activeRound: emptyActiveRound(null),
  });
}

/**
 * Reassigns any player seat to the Host device anytime mid-game
 * (e.g., dead battery), preserving all tokens, score, and current round entries.
 */
export function takeOverPlayerOnHost(state: RoomState, playerId: string): RoomState {
  if (state.displayOnly) return state;
  const idx = state.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return state;
  const player = state.players[idx]!;
  if (player.deviceId === state.hostDeviceId) return state;
  const nextPlayers = [...state.players];
  nextPlayers[idx] = { ...player, deviceId: state.hostDeviceId };
  return bumpRev({ ...state, players: nextPlayers });
}

/**
 * Hot-swaps a non-host device's transport ('webrtc' | 'qr') without losing state.
 */
export function setDeviceTransport(
  state: RoomState,
  deviceId: string,
  transport: RemoteTransportKind,
  connected?: boolean,
  now: number = Date.now(),
): RoomState {
  if (!hasOwn(state.devices, deviceId)) return state;
  const device = state.devices[deviceId]!;
  if (device.isHost) return state;
  return bumpRev({
    ...state,
    devices: {
      ...state.devices,
      [deviceId]: {
        ...device,
        transport,
        connected: connected ?? (transport === 'qr' ? true : false),
        lastSeenAt: now,
      },
    },
  });
}

export function setDeviceConnected(
  state: RoomState,
  deviceId: string,
  connected: boolean,
  now: number = Date.now(),
): RoomState {
  if (!hasOwn(state.devices, deviceId)) return state;
  const device = state.devices[deviceId]!;
  if (device.isHost || device.connected === connected) return state;
  return {
    ...state,
    devices: {
      ...state.devices,
      [deviceId]: {
        ...device,
        connected,
        lastSeenAt: now,
      },
    },
  };
}

export function resetRemoteConnections(state: RoomState): RoomState {
  let changed = false;
  const nextDevices: Record<string, Device> = {};
  for (const [id, dev] of Object.entries(state.devices)) {
    if (!dev.isHost && dev.transport === 'webrtc' && dev.connected) {
      nextDevices[id] = { ...dev, connected: false };
      changed = true;
    } else {
      nextDevices[id] = dev;
    }
  }
  return changed ? { ...state, devices: nextDevices } : state;
}

export function startGame(state: RoomState): RoomState {
  if (state.phase !== 'lobby' || state.players.length === 0) return state;
  const nextDevices: Record<string, Device> = {};
  for (const [id, dev] of Object.entries(state.devices)) {
    nextDevices[id] = dev.isHost ? dev : { ...dev, lockedSeats: true };
  }
  const readerId = state.players[0]?.id ?? null;
  return bumpRev({
    ...state,
    round: 1,
    readerCursor: 0,
    phase: 'mode_select',
    devices: nextDevices,
    activeRound: emptyActiveRound(readerId),
  });
}

export function selectRoundMode(state: RoomState, mode: RoundMode): RoomState {
  if (state.phase !== 'mode_select') return state;
  return bumpRev({
    ...state,
    phase: mode === 'number_line' ? 'estimate' : 'bet',
    activeRound: {
      ...emptyActiveRound(state.activeRound.readerPlayerId ?? getReaderPlayerId(state)),
      mode,
    },
  });
}

export function submitHostLocalEstimates(state: RoomState, entries: EstimateEntry[]): RoomState {
  if (state.displayOnly) return state;
  if (state.phase !== 'estimate' || state.activeRound.mode !== 'number_line') return state;
  const nextEstimates = { ...state.activeRound.estimates };
  const seen = new Set<string>();
  let changed = false;
  for (const entry of entries) {
    if (seen.has(entry.playerId)) continue;
    seen.add(entry.playerId);
    const player = state.players.find((p) => p.id === entry.playerId);
    if (!player || player.deviceId !== state.hostDeviceId) continue;
    if (!Number.isFinite(entry.value)) continue;
    nextEstimates[entry.playerId] = {
      playerId: entry.playerId,
      value: entry.value,
      display: entry.display,
    };
    changed = true;
  }
  if (!changed) return state;
  return bumpRev({
    ...state,
    activeRound: {
      ...state.activeRound,
      estimates: nextEstimates,
    },
  });
}

export function submitHostLocalBets(state: RoomState, entries: BetEntry[]): RoomState {
  if (state.displayOnly) return state;
  if (state.phase !== 'bet') return state;
  const nextBets = { ...state.activeRound.bets };
  const validTokens = new Set(state.config.tokenValues);
  const seen = new Set<string>();
  let changed = false;
  for (const entry of entries) {
    if (seen.has(entry.playerId)) continue;
    seen.add(entry.playerId);
    const player = state.players.find((p) => p.id === entry.playerId);
    if (!player || player.deviceId !== state.hostDeviceId) continue;
    if (!validTokens.has(entry.token) || player.usedTokens.includes(entry.token)) continue;
    const choiceCheck = validateBetChoice(state, entry.choice);
    if (!choiceCheck.valid) continue;
    nextBets[entry.playerId] = {
      playerId: entry.playerId,
      choice: choiceCheck.normalized,
      token: entry.token,
    };
    changed = true;
  }
  if (!changed) return state;
  return bumpRev({
    ...state,
    activeRound: {
      ...state.activeRound,
      bets: nextBets,
    },
  });
}

export function revealEstimates(state: RoomState): RoomState {
  if (state.phase !== 'estimate' || state.activeRound.mode !== 'number_line') return state;
  const entries = Object.values(state.activeRound.estimates);
  if (entries.length === 0) return state;
  return bumpRev({
    ...state,
    phase: 'estimate_reveal',
    activeRound: {
      ...state.activeRound,
      numberLine: buildNumberLine(entries),
    },
  });
}

export function startNumberLineBetting(state: RoomState): RoomState {
  if (state.phase !== 'estimate_reveal' || !state.activeRound.numberLine) return state;
  return bumpRev({
    ...state,
    phase: 'bet',
  });
}

export function revealRound(
  state: RoomState,
  correctAnswer: string,
  correctNumber?: number,
): RoomState {
  if (state.phase !== 'bet') return state;
  const cleanAnswer = correctAnswer.trim();
  if (!cleanAnswer) return state;
  if (state.activeRound.mode === 'number_line') {
    if (correctNumber === undefined || !Number.isFinite(correctNumber)) return state;
  } else {
    const check = validateBetChoice(state, cleanAnswer);
    if (!check.valid) return state;
  }

  const normalizedAnswer =
    state.activeRound.mode === 'number_line' ? cleanAnswer : cleanAnswer.toUpperCase();
  const outcomes = evaluateRoundOutcomes(state, normalizedAnswer, correctNumber);
  return bumpRev({
    ...state,
    phase: 'reveal',
    activeRound: {
      ...state.activeRound,
      correctAnswer: normalizedAnswer,
      correctNumber: correctNumber ?? null,
      outcomes,
    },
  });
}

export function toggleFriendshipOverride(
  state: RoomState,
  playerId: string,
  note: string = FRIENDSHIP_OVERRIDE_MESSAGE,
): RoomState {
  if (state.phase !== 'reveal' || !state.activeRound.outcomes) return state;
  if (!hasOwn(state.activeRound.outcomes, playerId)) return state;
  const current = state.activeRound.outcomes[playerId]!;
  const nextFinal = !current.finalCorrect;
  const overridden = nextFinal !== current.autoCorrect;
  return bumpRev({
    ...state,
    activeRound: {
      ...state.activeRound,
      outcomes: {
        ...state.activeRound.outcomes,
        [playerId]: {
          ...current,
          finalCorrect: nextFinal,
          overridden,
          overrideNote: overridden ? note : undefined,
        },
      },
    },
  });
}

export function commitRoundAndAdvance(state: RoomState, now: number = Date.now()): RoomState {
  if (state.phase !== 'reveal' || !state.activeRound.outcomes || !state.activeRound.mode) {
    return state;
  }

  const outcomes = state.activeRound.outcomes;
  const nextPlayers = state.players.map((p) => {
    if (!hasOwn(outcomes, p.id)) return p;
    const outcome = outcomes[p.id]!;
    const usedTokens = p.usedTokens.includes(outcome.token)
      ? p.usedTokens
      : [...p.usedTokens, outcome.token];
    const keptTokens = outcome.finalCorrect
      ? [...p.keptTokens, outcome.token]
      : p.keptTokens;
    const discardedTokens = !outcome.finalCorrect
      ? [...p.discardedTokens, outcome.token]
      : p.discardedTokens;
    const score = keptTokens.reduce((sum, n) => sum + n, 0);
    return {
      ...p,
      usedTokens,
      keptTokens,
      discardedTokens,
      score,
    };
  });

  const record: RoundRecord = {
    round: state.round,
    mode: state.activeRound.mode,
    readerPlayerId: state.activeRound.readerPlayerId ?? getReaderPlayerId(state) ?? '',
    correctAnswer: state.activeRound.correctAnswer ?? '',
    correctNumber: state.activeRound.correctNumber ?? undefined,
    estimates:
      state.activeRound.mode === 'number_line'
        ? { ...state.activeRound.estimates }
        : undefined,
    numberLine: state.activeRound.numberLine ?? undefined,
    outcomes: { ...outcomes },
  };

  const isFinal = state.round >= state.config.totalRounds;
  const curReaderIdx = state.activeRound.readerPlayerId
    ? nextPlayers.findIndex((p) => p.id === state.activeRound.readerPlayerId)
    : -1;
  const nextCursor =
    curReaderIdx >= 0
      ? (curReaderIdx + 1) % nextPlayers.length
      : (state.readerCursor + 1) % Math.max(1, nextPlayers.length);
  const nextReaderId =
    !isFinal && nextPlayers.length > 0 ? nextPlayers[nextCursor]?.id ?? null : null;

  const nextHistory = [...state.history, record];
  const nextCompleted = isFinal
    ? [
        ...(state.completedGames ?? []),
        {
          gameNumber: state.gameNumber || 1,
          finishedAt: now,
          totalRounds: state.config.totalRounds,
          standings: computeCompetitionStandings(nextPlayers),
          history: nextHistory,
        },
      ]
    : state.completedGames ?? [];

  return bumpRev({
    ...state,
    players: nextPlayers,
    history: nextHistory,
    completedGames: nextCompleted,
    round: isFinal ? state.round : state.round + 1,
    readerCursor: isFinal ? state.readerCursor : nextCursor,
    phase: isFinal ? 'finished' : 'mode_select',
    activeRound: emptyActiveRound(nextReaderId),
  });
}

// ---------------------------------------------------------------------------
// Transport-Agnostic Client RPC Handler (WebRTC + QR-RPC share this exact fn)
// ---------------------------------------------------------------------------

export function applyClientRpc(
  state: RoomState,
  rpc: ClientRpc,
  now: number = Date.now(),
  idGen: (prefix: string, len?: number) => string = randomId,
): RpcResult {
  if (!rpc || rpc.v !== 1) {
    return { state, accepted: false, error: 'Unsupported RPC version.' };
  }
  if (typeof rpc.roomId !== 'string' || rpc.roomId.toUpperCase() !== state.roomId.toUpperCase()) {
    return {
      state,
      accepted: false,
      error: `Room code mismatch (got ${String(rpc.roomId)}, expected ${state.roomId}).`,
    };
  }
  if (!isSafeId(rpc.deviceId)) {
    return { state, accepted: false, error: 'Invalid device ID.' };
  }
  if (rpc.deviceId === state.hostDeviceId) {
    return { state, accepted: false, error: 'Cannot apply remote RPC from host device ID.' };
  }
  if (!Number.isSafeInteger(rpc.seq) || rpc.seq < 1) {
    return { state, accepted: false, error: 'Invalid RPC sequence number.' };
  }

  // Per-device secret auth check (prevents cross-device spoofing from HostSnapshot IDs)
  const expectedSecret = hasOwn(state.deviceSecrets, rpc.deviceId)
    ? state.deviceSecrets[rpc.deviceId]
    : undefined;
  if (expectedSecret !== undefined && rpc.authToken !== expectedSecret) {
    return {
      state,
      accepted: false,
      error: 'Device authentication token mismatch. Ask the Host to Take Over your seat.',
    };
  }
  if (rpc.type === 'JOIN_DEVICE' && expectedSecret === undefined && !isValidAuthToken(rpc.authToken)) {
    return {
      state,
      accepted: false,
      error: 'Missing or invalid device authentication token.',
    };
  }

  const rpcRound = rpc.type === 'JOIN_DEVICE' ? 0 : rpc.round;
  if (rpc.type !== 'JOIN_DEVICE' && (!Number.isSafeInteger(rpcRound) || rpcRound < 1)) {
    return { state, accepted: false, error: 'Invalid round number.' };
  }

  const dedupeKey = `${rpc.deviceId}:${rpcRound}:${rpc.type}`;
  const lastSeq = hasOwn(state.processedSeqs, dedupeKey)
    ? state.processedSeqs[dedupeKey]
    : undefined;
  if (lastSeq !== undefined && rpc.seq <= lastSeq) {
    return { state, accepted: true, duplicate: true };
  }

  if (rpc.type === 'JOIN_DEVICE') {
    const existingDevice = hasOwn(state.devices, rpc.deviceId)
      ? state.devices[rpc.deviceId]
      : undefined;
    const existingOwned = state.players.filter((p) => p.deviceId === rpc.deviceId);

    if (!Array.isArray(rpc.players) || rpc.players.length === 0) {
      return { state, accepted: false, error: 'Device must declare at least 1 seat.' };
    }
    if (rpc.players.length > MAX_SEATS_PER_DEVICE) {
      return {
        state,
        accepted: false,
        error: `A single phone may hold at most ${MAX_SEATS_PER_DEVICE} seats.`,
      };
    }

    // Validate player IDs & duplicates
    const seenIncomingIds = new Set<string>();
    for (const input of rpc.players) {
      if (!input || typeof input !== 'object') {
        return { state, accepted: false, error: 'Invalid player entry in join request.' };
      }
      if (input.id !== undefined) {
        if (!isSafeId(input.id)) {
          return { state, accepted: false, error: 'Invalid player seat ID.' };
        }
        if (seenIncomingIds.has(input.id)) {
          return { state, accepted: false, error: 'Duplicate player seat ID in join request.' };
        }
        seenIncomingIds.add(input.id);
      }
    }

    const seatsLocked = existingDevice?.lockedSeats || state.phase !== 'lobby';
    if (seatsLocked) {
      // Allow reconnect if device still owns >=1 seat, includes all currently owned seats,
      // and any extra incoming IDs are seats the Host took over (not another remote phone's seats).
      const incomingIds = rpc.players
        .map((p) => p.id)
        .filter((id): id is string => Boolean(id));
      const incomingSet = new Set(incomingIds);
      const ownedIds = existingOwned.map((p) => p.id);
      const ownsAllCurrent = ownedIds.length > 0 && ownedIds.every((id) => incomingSet.has(id));
      const extrasAreHostOwned = incomingIds.every((id) => {
        if (ownedIds.includes(id)) return true;
        const p = state.players.find((pl) => pl.id === id);
        return Boolean(p && p.deviceId === state.hostDeviceId);
      });
      if (!existingDevice || !ownsAllCurrent || !extrasAreHostOwned) {
        return {
          state,
          accepted: false,
          error:
            'Player phone seats are locked after Round 1 starts. Ask the Host to add local seats or take over.',
        };
      }
      return {
        state: bumpRev({
          ...state,
          devices: {
            ...state.devices,
            [rpc.deviceId]: {
              ...existingDevice,
              transport: rpc.transport,
              connected: true,
              lastSeenAt: now,
            },
          },
          processedSeqs: recordProcessedSeq(state.processedSeqs, dedupeKey, rpc.seq),
        }),
        accepted: true,
      };
    }

    const otherPlayers = state.players.filter((p) => p.deviceId !== rpc.deviceId);
    if (otherPlayers.length + rpc.players.length > MAX_PLAYERS_PER_ROOM) {
      return {
        state,
        accepted: false,
        error: `Room player limit (${MAX_PLAYERS_PER_ROOM}) reached.`,
      };
    }

    const otherPlayerIds = new Set(otherPlayers.map((p) => p.id));
    for (const input of rpc.players) {
      if (input.id && otherPlayerIds.has(input.id)) {
        return {
          state,
          accepted: false,
          error: 'Requested player seat ID already belongs to another phone.',
        };
      }
    }

    const nextDevice: Device = {
      id: rpc.deviceId,
      label: sanitizeName(rpc.label, 'Player Phone'),
      transport: rpc.transport,
      isHost: false,
      lockedSeats: false,
      connected: true,
      lastSeenAt: now,
    };

    const nextOwned: Player[] = rpc.players.map((input, idx) => {
      const prior = input.id ? existingOwned.find((p) => p.id === input.id) : undefined;
      return {
        id: input.id ?? prior?.id ?? idGen('p', 6),
        name: sanitizeName(input.name, `Player ${otherPlayers.length + idx + 1}`),
        color: sanitizeColor(
          input.color,
          PLAYER_COLORS[(otherPlayers.length + idx) % PLAYER_COLORS.length]!,
        ),
        deviceId: rpc.deviceId,
        usedTokens: prior?.usedTokens ?? [],
        keptTokens: prior?.keptTokens ?? [],
        discardedTokens: prior?.discardedTokens ?? [],
        score: prior?.score ?? 0,
      };
    });

    if (rpc.transport !== 'webrtc' && rpc.transport !== 'qr') {
      return { state, accepted: false, error: 'Invalid remote transport.' };
    }
    const nextSecrets = { ...state.deviceSecrets };
    if (expectedSecret === undefined && isValidAuthToken(rpc.authToken)) {
      nextSecrets[rpc.deviceId] = rpc.authToken;
    }

    return {
      state: bumpRev({
        ...state,
        devices: { ...state.devices, [rpc.deviceId]: nextDevice },
        deviceSecrets: nextSecrets,
        players: [...otherPlayers, ...nextOwned],
        processedSeqs: recordProcessedSeq(state.processedSeqs, dedupeKey, rpc.seq),
      }),
      accepted: true,
    };
  }

  if (!hasOwn(state.devices, rpc.deviceId)) {
    return { state, accepted: false, error: 'Unknown device. Join the lobby first.' };
  }
  const device = state.devices[rpc.deviceId]!;
  const hostGameNum = state.gameNumber || 1;
  const rpcGameNum = rpc.gameNumber ?? 1;
  if (rpcGameNum !== hostGameNum) {
    return {
      state,
      accepted: false,
      error: `Game mismatch (got Game ${rpcGameNum}, host is on Game ${hostGameNum}). Scan the Host Sync QR to sync for Game ${hostGameNum}.`,
    };
  }
  if (rpc.round !== state.round) {
    return {
      state,
      accepted: false,
      error: `Round mismatch (got round ${rpc.round}, host is on round ${state.round}).`,
    };
  }

  if (rpc.type === 'SUBMIT_ESTIMATES') {
    if (state.phase !== 'estimate' || state.activeRound.mode !== 'number_line') {
      return { state, accepted: false, error: 'Host is not accepting Number Line estimates right now.' };
    }
    if (!Array.isArray(rpc.entries) || rpc.entries.length === 0) {
      return { state, accepted: false, error: 'Estimate batch is empty.' };
    }

    const nextEstimates = { ...state.activeRound.estimates };
    const seenIds = new Set<string>();
    for (const entry of rpc.entries) {
      if (!entry || typeof entry !== 'object' || !isSafeId(entry.playerId)) {
        return { state, accepted: false, error: 'Invalid player seat ID.' };
      }
      if (seenIds.has(entry.playerId)) {
        return { state, accepted: false, error: 'Duplicate player seat in estimate batch.' };
      }
      seenIds.add(entry.playerId);
      const player = state.players.find((p) => p.id === entry.playerId);
      if (!player) {
        return { state, accepted: false, error: `Unknown player seat ${entry.playerId}.` };
      }
      if (player.deviceId !== rpc.deviceId) {
        return {
          state,
          accepted: false,
          error: `Seat ${player.name} is not assigned to this phone.`,
        };
      }
      if (!Number.isFinite(entry.value)) {
        return { state, accepted: false, error: `Invalid estimate for ${player.name}.` };
      }
      nextEstimates[entry.playerId] = {
        playerId: entry.playerId,
        value: entry.value,
        display:
          typeof entry.display === 'string'
            ? truncateCodePoints(entry.display, 32)
            : String(entry.value),
      };
    }

    return {
      state: bumpRev({
        ...state,
        devices: {
          ...state.devices,
          [rpc.deviceId]: { ...device, lastSeenAt: now },
        },
        activeRound: {
          ...state.activeRound,
          estimates: nextEstimates,
        },
        processedSeqs: recordProcessedSeq(state.processedSeqs, dedupeKey, rpc.seq),
      }),
      accepted: true,
    };
  }

  if (rpc.type === 'SUBMIT_BETS') {
    if (state.phase !== 'bet') {
      return { state, accepted: false, error: 'Host is not accepting bets right now.' };
    }
    if (!Array.isArray(rpc.entries) || rpc.entries.length === 0) {
      return { state, accepted: false, error: 'Bet batch is empty.' };
    }

    const validTokens = new Set(state.config.tokenValues);
    const nextBets = { ...state.activeRound.bets };
    const seenIds = new Set<string>();

    for (const entry of rpc.entries) {
      if (!entry || typeof entry !== 'object' || !isSafeId(entry.playerId)) {
        return { state, accepted: false, error: 'Invalid player seat ID.' };
      }
      if (seenIds.has(entry.playerId)) {
        return { state, accepted: false, error: 'Duplicate player seat in bet batch.' };
      }
      seenIds.add(entry.playerId);
      const player = state.players.find((p) => p.id === entry.playerId);
      if (!player) {
        return { state, accepted: false, error: `Unknown player seat ${entry.playerId}.` };
      }
      if (player.deviceId !== rpc.deviceId) {
        return {
          state,
          accepted: false,
          error: `Seat ${player.name} is not assigned to this phone.`,
        };
      }
      if (!validTokens.has(entry.token)) {
        return { state, accepted: false, error: `Token ${entry.token} is not valid in this room.` };
      }
      if (player.usedTokens.includes(entry.token)) {
        return {
          state,
          accepted: false,
          error: `${player.name} already used token ${entry.token}.`,
        };
      }
      if (typeof entry.choice !== 'string') {
        return { state, accepted: false, error: `Invalid answer choice for ${player.name}.` };
      }
      const choiceCheck = validateBetChoice(state, entry.choice);
      if (!choiceCheck.valid) {
        return { state, accepted: false, error: choiceCheck.error };
      }
      // Store normalized uppercase choice so Number Line scoring never misses 's0' vs 'S0'
      nextBets[entry.playerId] = {
        playerId: entry.playerId,
        choice: choiceCheck.normalized,
        token: entry.token,
      };
    }

    return {
      state: bumpRev({
        ...state,
        devices: {
          ...state.devices,
          [rpc.deviceId]: { ...device, lastSeenAt: now },
        },
        activeRound: {
          ...state.activeRound,
          bets: nextBets,
        },
        processedSeqs: recordProcessedSeq(state.processedSeqs, dedupeKey, rpc.seq),
      }),
      accepted: true,
    };
  }

  return { state, accepted: false, error: 'Unknown RPC type.' };
}

/**
 * Builds the authoritative Host -> Client snapshot.
 * IMPORTANT: Never leaks secret estimates during `estimate`, secret bets during `bet`,
 * or private `deviceSecrets`.
 */
export function buildHostSnapshot(state: RoomState): HostSnapshot {
  const lockedPlayerIds =
    state.phase === 'estimate'
      ? Object.keys(state.activeRound.estimates)
      : state.phase === 'bet'
        ? Object.keys(state.activeRound.bets)
        : [];

  const reveal =
    state.phase === 'reveal' && state.activeRound.outcomes && state.activeRound.correctAnswer !== null
      ? {
          correctAnswer: state.activeRound.correctAnswer,
          correctNumber: state.activeRound.correctNumber ?? undefined,
          outcomes: Object.fromEntries(
            Object.entries(state.activeRound.outcomes).map(([pid, o]) => [
              pid,
              {
                choice: o.choice,
                token: o.token,
                correct: o.finalCorrect,
                overridden: o.overridden,
              },
            ]),
          ),
        }
      : null;

  const tableWins: Record<string, number> = {};
  for (const game of state.completedGames ?? []) {
    for (const s of game.standings) {
      if (s.won) {
        tableWins[s.playerId] = (tableWins[s.playerId] ?? 0) + 1;
      }
    }
  }
  const hasWins = Object.keys(tableWins).length > 0;
  const gameNumber = state.gameNumber || 1;

  return {
    v: 1,
    roomId: state.roomId,
    rev: state.rev,
    ...(gameNumber > 1 ? { gameNumber } : {}),
    ...(hasWins ? { tableWins } : {}),
    round: state.round,
    phase: state.phase,
    mode: state.activeRound.mode,
    config: state.config,
    readerPlayerId: getReaderPlayerId(state),
    players: state.players.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      deviceId: p.deviceId,
      usedTokens: [...p.usedTokens],
      score: p.score,
    })),
    lockedPlayerIds,
    numberLine:
      state.phase === 'estimate_reveal' || state.phase === 'bet' || state.phase === 'reveal'
        ? state.activeRound.numberLine
        : null,
    reveal,
  };
}
