import {
  bumpRev,
  emptyActiveRound,
  isColorTaken,
  normalizeColor,
  pickUniqueColor,
  randomId,
  sanitizeColor,
  sanitizeName,
  validateBetChoice,
} from './helpers';
import { computeCompetitionStandings } from './tableHistory';
import {
  DEFAULT_TOKEN_VALUES,
  DEFAULT_TOTAL_ROUNDS,
  FRIENDSHIP_OVERRIDE_MESSAGE,
  HEX_COLOR_PATTERN,
  MAX_NAME_LENGTH,
  MAX_PLAYERS_PER_ROOM,
  MAX_TOKEN_VALUE,
  PLAYER_COLORS,
  hasOwn,
  truncateCodePoints,
  type BetEntry,
  type Device,
  type EstimateEntry,
  type HostSnapshot,
  type Player,
  type RemoteTransportKind,
  type RoomConfig,
  type RoomState,
  type RoundMode,
  type RoundRecord,
} from './types';
import { buildNumberLine, evaluateRoundOutcomes } from './scoring';

export { randomId } from './helpers';

export function generateAuthToken(): string {
  return randomId('t', 24);
}

export function generateRoomCode(): string {
  return randomId('', 6);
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
  const usedColors = new Set(state.players.map((p) => normalizeColor(p.color)));
  let chosenColor: string;
  if (color !== undefined) {
    if (!HEX_COLOR_PATTERN.test(color) || usedColors.has(normalizeColor(color))) {
      return state;
    }
    chosenColor = color;
  } else {
    chosenColor = pickUniqueColor(usedColors);
  }
  const player: Player = {
    id: idGen('p', 6),
    name: cleanName,
    color: chosenColor,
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

export function updatePlayerProfile(
  state: RoomState,
  playerId: string,
  patch: { name?: string; color?: string },
): { state: RoomState; error?: string } {
  const target = state.players.find((p) => p.id === playerId);
  if (!target) return { state, error: 'Player not found.' };

  let nextName = target.name;
  if (patch.name !== undefined) {
    const trimmed = truncateCodePoints(patch.name.trim(), MAX_NAME_LENGTH).trim();
    if (!trimmed) return { state, error: 'Player name cannot be empty.' };
    nextName = trimmed;
  }

  let nextColor = target.color;
  if (patch.color !== undefined) {
    if (!HEX_COLOR_PATTERN.test(patch.color)) {
      return { state, error: 'Invalid color format.' };
    }
    const owner = isColorTaken(state.players, patch.color, playerId);
    if (owner) {
      return { state, error: `Color is already taken by ${owner.name}.` };
    }
    nextColor = patch.color;
  }

  if (nextName === target.name && nextColor === target.color) {
    return { state };
  }

  return {
    state: bumpRev({
      ...state,
      players: state.players.map((p) =>
        p.id === playerId ? { ...p, name: nextName, color: nextColor } : p,
      ),
    }),
  };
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

export {
  computeCompetitionStandings,
  computeTableLeaderboard,
  returnToTableLobby,
  startNextGame,
} from './tableHistory';
export { applyClientRpc } from './rpcReducer';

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

  const lockedChoices =
    state.phase === 'bet' && lockedPlayerIds.length > 0
      ? Object.fromEntries(
          lockedPlayerIds.map((pid) => [pid, state.activeRound.bets[pid]!.choice]),
        )
      : undefined;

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
    ...(lockedChoices ? { lockedChoices } : {}),
    numberLine:
      state.phase === 'estimate_reveal' || state.phase === 'bet' || state.phase === 'reveal'
        ? state.activeRound.numberLine
        : null,
    reveal,
  };
}
