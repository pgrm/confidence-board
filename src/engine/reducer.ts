import {
  DEFAULT_TOKEN_VALUES,
  DEFAULT_TOTAL_ROUNDS,
  FRIENDSHIP_OVERRIDE_MESSAGE,
  MODE_CHOICES,
  PLAYER_COLORS,
  type ActiveRoundState,
  type BetEntry,
  type ClientRpc,
  type Device,
  type EstimateEntry,
  type HostSnapshot,
  type Player,
  type RemoteTransportKind,
  type RoomConfig,
  type RoomState,
  type RoundMode,
  type RoundRecord,
  type RpcResult,
} from './types';
import { buildNumberLine, evaluateRoundOutcomes } from './scoring';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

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

export function generateRoomCode(): string {
  return randomId('', 6);
}

function emptyActiveRound(): ActiveRoundState {
  return {
    mode: null,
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

export function createInitialRoom(
  hostName: string,
  hostColor: string = PLAYER_COLORS[0],
  config?: Partial<RoomConfig>,
  now: number = Date.now(),
): RoomState {
  const roomId = generateRoomCode();
  const hostDeviceId = randomId('d', 6);
  const hostPlayerId = randomId('p', 6);

  const tokenValues = config?.tokenValues?.length
    ? [...config.tokenValues].sort((a, b) => a - b)
    : [...DEFAULT_TOKEN_VALUES];
  const totalRounds =
    config?.totalRounds && config.totalRounds > 0
      ? Math.min(config.totalRounds, tokenValues.length)
      : Math.min(DEFAULT_TOTAL_ROUNDS, tokenValues.length);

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
    name: hostName.trim() || 'Host',
    color: hostColor,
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
    config: { totalRounds, tokenValues },
    round: 0,
    phase: 'lobby',
    devices: { [hostDeviceId]: hostDevice },
    players: [hostPlayer],
    activeRound: emptyActiveRound(),
    history: [],
    processedSeqs: {},
  };
}

export function getReaderPlayerId(state: RoomState): string | null {
  if (state.players.length === 0 || state.round <= 0) return null;
  const idx = (state.round - 1) % state.players.length;
  return state.players[idx]?.id ?? null;
}

export function getAvailableTokens(player: Player, config: RoomConfig): number[] {
  const used = new Set(player.usedTokens);
  return config.tokenValues.filter((v) => !used.has(v));
}

export function updateRoomConfig(state: RoomState, patch: Partial<RoomConfig>): RoomState {
  if (state.phase !== 'lobby') return state;
  const tokenValues = patch.tokenValues
    ? Array.from(new Set(patch.tokenValues.filter((n) => Number.isFinite(n) && n > 0))).sort(
        (a, b) => a - b,
      )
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
 */
export function addHostLocalPlayer(state: RoomState, name: string, color?: string): RoomState {
  const cleanName = name.trim();
  if (!cleanName) return state;
  const nextColor = color ?? PLAYER_COLORS[state.players.length % PLAYER_COLORS.length]!;
  const player: Player = {
    id: randomId('p', 6),
    name: cleanName,
    color: nextColor,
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
): RoomState {
  const idx = state.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return state;
  const existing = state.players[idx]!;
  const nextPlayers = [...state.players];
  nextPlayers[idx] = {
    ...existing,
    name: patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
    color: patch.color ?? existing.color,
  };
  return bumpRev({ ...state, players: nextPlayers });
}

export function removeHostLocalPlayer(state: RoomState, playerId: string): RoomState {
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
 * Reassigns any player seat to the Host device anytime mid-game
 * (e.g., dead battery), preserving all tokens, score, and current round entries.
 */
export function takeOverPlayerOnHost(state: RoomState, playerId: string): RoomState {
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
  const device = state.devices[deviceId];
  if (!device || device.isHost) return state;
  return bumpRev({
    ...state,
    devices: {
      ...state.devices,
      [deviceId]: {
        ...device,
        transport,
        connected: connected ?? (transport === 'qr' ? true : device.connected),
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
  const device = state.devices[deviceId];
  if (!device || device.isHost) return state;
  if (device.connected === connected) return state;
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

export function startGame(state: RoomState): RoomState {
  if (state.phase !== 'lobby' || state.players.length === 0) return state;
  const nextDevices: Record<string, Device> = {};
  for (const [id, dev] of Object.entries(state.devices)) {
    nextDevices[id] = dev.isHost ? dev : { ...dev, lockedSeats: true };
  }
  return bumpRev({
    ...state,
    round: 1,
    phase: 'mode_select',
    devices: nextDevices,
    activeRound: emptyActiveRound(),
  });
}

export function selectRoundMode(state: RoomState, mode: RoundMode): RoomState {
  if (state.phase !== 'mode_select') return state;
  return bumpRev({
    ...state,
    phase: mode === 'number_line' ? 'estimate' : 'bet',
    activeRound: {
      ...emptyActiveRound(),
      mode,
    },
  });
}

export function submitHostLocalEstimates(state: RoomState, entries: EstimateEntry[]): RoomState {
  if (state.phase !== 'estimate' || state.activeRound.mode !== 'number_line') return state;
  const nextEstimates = { ...state.activeRound.estimates };
  for (const entry of entries) {
    const player = state.players.find((p) => p.id === entry.playerId);
    if (!player || player.deviceId !== state.hostDeviceId) continue;
    if (!Number.isFinite(entry.value)) continue;
    nextEstimates[entry.playerId] = entry;
  }
  return bumpRev({
    ...state,
    activeRound: {
      ...state.activeRound,
      estimates: nextEstimates,
    },
  });
}

export function submitHostLocalBets(state: RoomState, entries: BetEntry[]): RoomState {
  if (state.phase !== 'bet') return state;
  const nextBets = { ...state.activeRound.bets };
  const validTokens = new Set(state.config.tokenValues);
  for (const entry of entries) {
    const player = state.players.find((p) => p.id === entry.playerId);
    if (!player || player.deviceId !== state.hostDeviceId) continue;
    if (!validTokens.has(entry.token) || player.usedTokens.includes(entry.token)) continue;
    if (!entry.choice.trim()) continue;
    nextBets[entry.playerId] = entry;
  }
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
  const outcomes = evaluateRoundOutcomes(state, correctAnswer, correctNumber);
  return bumpRev({
    ...state,
    phase: 'reveal',
    activeRound: {
      ...state.activeRound,
      correctAnswer,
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
  const current = state.activeRound.outcomes[playerId];
  if (!current) return state;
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

export function commitRoundAndAdvance(state: RoomState): RoomState {
  if (state.phase !== 'reveal' || !state.activeRound.outcomes || !state.activeRound.mode) {
    return state;
  }

  const outcomes = state.activeRound.outcomes;
  const nextPlayers = state.players.map((p) => {
    const outcome = outcomes[p.id];
    if (!outcome) return p;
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
    readerPlayerId: getReaderPlayerId(state) ?? '',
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
  return bumpRev({
    ...state,
    players: nextPlayers,
    history: [...state.history, record],
    round: isFinal ? state.round : state.round + 1,
    phase: isFinal ? 'finished' : 'mode_select',
    activeRound: emptyActiveRound(),
  });
}

// ---------------------------------------------------------------------------
// Transport-Agnostic Client RPC Handler (WebRTC + QR-RPC share this exact fn)
// ---------------------------------------------------------------------------

export function applyClientRpc(
  state: RoomState,
  rpc: ClientRpc,
  now: number = Date.now(),
): RpcResult {
  if (rpc.v !== 1) {
    return { state, accepted: false, error: 'Unsupported RPC version.' };
  }
  if (rpc.roomId.toUpperCase() !== state.roomId.toUpperCase()) {
    return {
      state,
      accepted: false,
      error: `Room code mismatch (got ${rpc.roomId}, expected ${state.roomId}).`,
    };
  }
  if (rpc.deviceId === state.hostDeviceId) {
    return { state, accepted: false, error: 'Cannot apply remote RPC from host device ID.' };
  }

  const rpcRound = rpc.type === 'JOIN_DEVICE' ? 0 : rpc.round;
  const dedupeKey = `${rpc.deviceId}:${rpcRound}:${rpc.type}`;
  const lastSeq = state.processedSeqs[dedupeKey];
  if (lastSeq !== undefined && rpc.seq <= lastSeq) {
    return { state, accepted: true, duplicate: true };
  }

  if (rpc.type === 'JOIN_DEVICE') {
    const existingDevice = state.devices[rpc.deviceId];
    const existingOwned = state.players.filter((p) => p.deviceId === rpc.deviceId);

    if (state.phase !== 'lobby') {
      // Allow idempotent reconnect only if seat set is identical.
      const incomingIds = rpc.players.map((p) => p.id).filter(Boolean).sort();
      const ownedIds = existingOwned.map((p) => p.id).sort();
      const sameSeats =
        existingDevice !== undefined &&
        incomingIds.length === ownedIds.length &&
        incomingIds.every((id, i) => id === ownedIds[i]);
      if (!sameSeats) {
        return {
          state,
          accepted: false,
          error: 'Player phone seats are locked after Round 1 starts. Ask the Host to add local seats or take over.',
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
          processedSeqs: { ...state.processedSeqs, [dedupeKey]: rpc.seq },
        }),
        accepted: true,
      };
    }

    if (rpc.players.length === 0) {
      return { state, accepted: false, error: 'Device must declare at least 1 seat.' };
    }

    const nextDevice: Device = {
      id: rpc.deviceId,
      label: rpc.label.trim() || 'Player Phone',
      transport: rpc.transport,
      isHost: false,
      lockedSeats: false,
      connected: true,
      lastSeenAt: now,
    };

    // Replace previous lobby seats owned by this deviceId cleanly
    const otherPlayers = state.players.filter((p) => p.deviceId !== rpc.deviceId);
    const nextOwned: Player[] = rpc.players.map((input, idx) => {
      const prior = existingOwned.find((p) => input.id && p.id === input.id);
      return {
        id: input.id && !otherPlayers.some((p) => p.id === input.id)
          ? input.id
          : prior?.id ?? randomId('p', 6),
        name: input.name.trim() || `Player ${otherPlayers.length + idx + 1}`,
        color: input.color || PLAYER_COLORS[(otherPlayers.length + idx) % PLAYER_COLORS.length]!,
        deviceId: rpc.deviceId,
        usedTokens: prior?.usedTokens ?? [],
        keptTokens: prior?.keptTokens ?? [],
        discardedTokens: prior?.discardedTokens ?? [],
        score: prior?.score ?? 0,
      };
    });

    return {
      state: bumpRev({
        ...state,
        devices: { ...state.devices, [rpc.deviceId]: nextDevice },
        players: [...otherPlayers, ...nextOwned],
        processedSeqs: { ...state.processedSeqs, [dedupeKey]: rpc.seq },
      }),
      accepted: true,
    };
  }

  const device = state.devices[rpc.deviceId];
  if (!device) {
    return { state, accepted: false, error: 'Unknown device. Join the lobby first.' };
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
    if (rpc.entries.length === 0) {
      return { state, accepted: false, error: 'Estimate batch is empty.' };
    }

    const nextEstimates = { ...state.activeRound.estimates };
    const seenIds = new Set<string>();
    for (const entry of rpc.entries) {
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
      nextEstimates[entry.playerId] = entry;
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
        processedSeqs: { ...state.processedSeqs, [dedupeKey]: rpc.seq },
      }),
      accepted: true,
    };
  }

  if (rpc.type === 'SUBMIT_BETS') {
    if (state.phase !== 'bet') {
      return { state, accepted: false, error: 'Host is not accepting bets right now.' };
    }
    if (rpc.entries.length === 0) {
      return { state, accepted: false, error: 'Bet batch is empty.' };
    }

    const validTokens = new Set(state.config.tokenValues);
    const activeMode = state.activeRound.mode;
    const validChoices =
      activeMode === 'number_line'
        ? new Set((state.activeRound.numberLine?.slots ?? []).map((s) => s.id.toUpperCase()))
        : activeMode
          ? new Set(MODE_CHOICES[activeMode].map((c) => c.value.toUpperCase()))
          : null;
    const nextBets = { ...state.activeRound.bets };
    const seenIds = new Set<string>();

    for (const entry of rpc.entries) {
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
      const normChoice = entry.choice.trim().toUpperCase();
      if (!normChoice) {
        return { state, accepted: false, error: `Missing answer choice for ${player.name}.` };
      }
      if (validChoices && !validChoices.has(normChoice)) {
        return {
          state,
          accepted: false,
          error: `Invalid choice "${entry.choice}" for ${activeMode?.replace('_', ' ')}.`,
        };
      }
      nextBets[entry.playerId] = entry;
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
        processedSeqs: { ...state.processedSeqs, [dedupeKey]: rpc.seq },
      }),
      accepted: true,
    };
  }

  return { state, accepted: false, error: 'Unknown RPC type.' };
}

/**
 * Builds the authoritative Host -> Client snapshot.
 * IMPORTANT: Never leaks secret estimates during `estimate` or secret bets during `bet`.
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

  return {
    v: 1,
    roomId: state.roomId,
    rev: state.rev,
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
