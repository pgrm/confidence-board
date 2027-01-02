import {
  bumpRev,
  normalizeColor,
  pickUniqueColor,
  randomId,
  sanitizeName,
  validateBetChoice,
} from './helpers';
import {
  HEX_COLOR_PATTERN,
  MAX_NAME_LENGTH,
  MAX_PLAYERS_PER_ROOM,
  MAX_SEATS_PER_DEVICE,
  hasOwn,
  isSafeId,
  isValidAuthToken,
  pruneProcessedSeqs,
  truncateCodePoints,
  type ClientRpc,
  type Device,
  type Player,
  type RoomState,
  type RpcResult,
} from './types';

const fallbackRandomId = randomId;

function mergeProcessedSeqs(
  processedSeqs: Record<string, number>,
  updates: Record<string, number>,
  activeDevices: Record<string, unknown>,
  currentRound: number,
): Record<string, number> {
  const updatedKeys = new Set(Object.keys(updates));
  const next: Record<string, number> = Object.create(null);
  for (const [k, v] of Object.entries(processedSeqs)) {
    if (!updatedKeys.has(k)) next[k] = v;
  }
  for (const [k, v] of Object.entries(updates)) {
    next[k] = v;
  }
  return pruneProcessedSeqs(next, activeDevices, currentRound, updatedKeys);
}

/**
 * Transport-agnostic client RPC reducer shared by Live Wi-Fi (WebRTC) and Offline QR.
 */
export function applyClientRpc(
  state: RoomState,
  rpc: ClientRpc,
  now: number = Date.now(),
  idGen: (prefix: string, len?: number) => string = fallbackRandomId,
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

  const isRoomLevelRpc = rpc.type === 'JOIN_DEVICE' || rpc.type === 'UPDATE_PROFILE';
  const rpcRound = isRoomLevelRpc ? 0 : rpc.round;
  if (!isRoomLevelRpc && (!Number.isSafeInteger(rpcRound) || rpcRound < 1)) {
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
      const isProfileUpdate = rpc.profileUpdate === true;
      const seqUpdates: Record<string, number> = { [dedupeKey]: rpc.seq };
      let nextPlayers = state.players;
      let anySeatProfileApplied = false;
      if (isProfileUpdate) {
        const incomingById = new Map(
          rpc.players
            .filter((input): input is typeof input & { id: string } => Boolean(input.id))
            .map((input) => [input.id, input]),
        );
        const isFreshProfileWrite = (pid: string): boolean => {
          const seatKey = `${rpc.deviceId}:${pid}:PROFILE_WRITE`;
          const lastProfileSeq = hasOwn(state.processedSeqs, seatKey)
            ? state.processedSeqs[seatKey]!
            : 0;
          return rpc.seq > lastProfileSeq;
        };
        const usedColors = new Set(
          state.players
            .filter((p) => p.deviceId !== rpc.deviceId || !isFreshProfileWrite(p.id))
            .map((p) => normalizeColor(p.color)),
        );
        nextPlayers = state.players.map((p) => {
          if (p.deviceId !== rpc.deviceId) return p;
          if (!isFreshProfileWrite(p.id)) return p;
          const incoming = incomingById.get(p.id);
          if (!incoming) return p;
          anySeatProfileApplied = true;
          seqUpdates[`${rpc.deviceId}:${p.id}:PROFILE_WRITE`] = rpc.seq;
          const preferred =
            typeof incoming.color === 'string' && HEX_COLOR_PATTERN.test(incoming.color)
              ? incoming.color
              : undefined;
          const nextColor =
            preferred && !usedColors.has(normalizeColor(preferred))
              ? preferred
              : !usedColors.has(normalizeColor(p.color))
                ? p.color
                : pickUniqueColor(usedColors, p.color);
          usedColors.add(normalizeColor(nextColor));
          return {
            ...p,
            name: sanitizeName(incoming.name, p.name),
            color: nextColor,
          };
        });
      }
      return {
        state: bumpRev({
          ...state,
          devices: {
            ...state.devices,
            [rpc.deviceId]: {
              ...existingDevice,
              label: anySeatProfileApplied
                ? sanitizeName(rpc.label, existingDevice.label)
                : existingDevice.label,
              transport: rpc.transport,
              connected: true,
              lastSeenAt: now,
            },
          },
          players: nextPlayers,
          processedSeqs: mergeProcessedSeqs(
            state.processedSeqs,
            seqUpdates,
            state.devices,
            state.round,
          ),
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

    const isProfileUpdate = rpc.profileUpdate === true;
    const seqUpdates: Record<string, number> = { [dedupeKey]: rpc.seq };
    const isFreshProfileWrite = (pid: string): boolean => {
      const seatKey = `${rpc.deviceId}:${pid}:PROFILE_WRITE`;
      const lastProfileSeq = hasOwn(state.processedSeqs, seatKey)
        ? state.processedSeqs[seatKey]!
        : 0;
      return rpc.seq > lastProfileSeq;
    };
    const shouldApplyExistingProfile = (prior: Player): boolean =>
      isProfileUpdate && isFreshProfileWrite(prior.id);

    const usedColors = new Set(otherPlayers.map((p) => normalizeColor(p.color)));
    // Reserve preserved existing seat colors before assigning new or edited seats.
    for (const input of rpc.players) {
      const prior = input.id ? existingOwned.find((p) => p.id === input.id) : undefined;
      if (prior && !shouldApplyExistingProfile(prior)) {
        usedColors.add(normalizeColor(prior.color));
      }
    }

    let anySeatProfileApplied = false;
    const nextOwned: Player[] = rpc.players.map((input, idx) => {
      const prior = input.id ? existingOwned.find((p) => p.id === input.id) : undefined;
      if (prior && !shouldApplyExistingProfile(prior)) {
        return prior;
      }
      if (prior) {
        anySeatProfileApplied = true;
        seqUpdates[`${rpc.deviceId}:${prior.id}:PROFILE_WRITE`] = rpc.seq;
      }
      const preferred =
        typeof input.color === 'string' && HEX_COLOR_PATTERN.test(input.color)
          ? input.color
          : undefined;
      const assignedColor = pickUniqueColor(usedColors, preferred);
      usedColors.add(normalizeColor(assignedColor));
      return {
        id: input.id ?? prior?.id ?? idGen('p', 6),
        name: sanitizeName(input.name, `Player ${otherPlayers.length + idx + 1}`),
        color: assignedColor,
        deviceId: rpc.deviceId,
        usedTokens: prior?.usedTokens ?? [],
        keptTokens: prior?.keptTokens ?? [],
        discardedTokens: prior?.discardedTokens ?? [],
        score: prior?.score ?? 0,
      };
    });

    const nextDevice: Device = {
      id: rpc.deviceId,
      label:
        existingDevice && !anySeatProfileApplied
          ? existingDevice.label
          : sanitizeName(rpc.label, existingDevice?.label ?? 'Player Phone'),
      transport: rpc.transport,
      isHost: false,
      lockedSeats: false,
      connected: true,
      lastSeenAt: now,
    };

    if (rpc.transport !== 'webrtc' && rpc.transport !== 'qr') {
      return { state, accepted: false, error: 'Invalid remote transport.' };
    }
    const nextSecrets = { ...state.deviceSecrets };
    if (expectedSecret === undefined && isValidAuthToken(rpc.authToken)) {
      nextSecrets[rpc.deviceId] = rpc.authToken;
    }

    const nextDevices = { ...state.devices, [rpc.deviceId]: nextDevice };
    return {
      state: bumpRev({
        ...state,
        devices: nextDevices,
        deviceSecrets: nextSecrets,
        players: [...otherPlayers, ...nextOwned],
        processedSeqs: mergeProcessedSeqs(
          state.processedSeqs,
          seqUpdates,
          nextDevices,
          state.round,
        ),
      }),
      accepted: true,
    };
  }

  if (rpc.type === 'UPDATE_PROFILE') {
    if (!hasOwn(state.devices, rpc.deviceId)) {
      return { state, accepted: false, error: 'Unknown device. Join the lobby first.' };
    }
    if (
      !Array.isArray(rpc.players) ||
      rpc.players.length === 0 ||
      rpc.players.length > MAX_SEATS_PER_DEVICE
    ) {
      return { state, accepted: false, error: 'Invalid profile update payload.' };
    }
    const seenIds = new Set<string>();
    const updates = new Map<string, { name: string; color: string }>();
    for (const entry of rpc.players) {
      if (!entry || typeof entry !== 'object' || !isSafeId(entry.id)) {
        return { state, accepted: false, error: 'Invalid player ID in profile update.' };
      }
      if (seenIds.has(entry.id)) {
        return { state, accepted: false, error: 'Duplicate player ID in profile update.' };
      }
      seenIds.add(entry.id);
      const owner = state.players.find((p) => p.id === entry.id);
      if (!owner || owner.deviceId !== rpc.deviceId) {
        return { state, accepted: false, error: 'Seat does not belong to this device.' };
      }
      const trimmedName =
        typeof entry.name === 'string'
          ? truncateCodePoints(entry.name.trim(), MAX_NAME_LENGTH).trim()
          : '';
      if (!trimmedName) {
        return { state, accepted: false, error: 'Player name cannot be empty.' };
      }
      if (typeof entry.color !== 'string' || !HEX_COLOR_PATTERN.test(entry.color)) {
        return { state, accepted: false, error: 'Invalid color in profile update.' };
      }
      updates.set(entry.id, { name: trimmedName, color: entry.color });
    }

    const activeUpdates = new Map<string, { name: string; color: string }>();
    const seqUpdates: Record<string, number> = { [dedupeKey]: rpc.seq };
    for (const [pid, patch] of updates.entries()) {
      const seatKey = `${rpc.deviceId}:${pid}:PROFILE_WRITE`;
      const lastProfileSeq = hasOwn(state.processedSeqs, seatKey)
        ? state.processedSeqs[seatKey]!
        : 0;
      if (rpc.seq > lastProfileSeq) {
        activeUpdates.set(pid, patch);
        seqUpdates[seatKey] = rpc.seq;
      }
    }

    const otherColors = new Set(
      state.players
        .filter((p) => !activeUpdates.has(p.id))
        .map((p) => normalizeColor(p.color)),
    );
    for (const { color } of activeUpdates.values()) {
      const norm = normalizeColor(color);
      if (otherColors.has(norm)) {
        return {
          state,
          accepted: false,
          error: 'That color is already taken by another player.',
        };
      }
      otherColors.add(norm);
    }

    const existingDevice = state.devices[rpc.deviceId]!;
    return {
      state: bumpRev({
        ...state,
        devices: {
          ...state.devices,
          [rpc.deviceId]: { ...existingDevice, lastSeenAt: now },
        },
        players: state.players.map((p) => {
          const patch = activeUpdates.get(p.id);
          return patch ? { ...p, name: patch.name, color: patch.color } : p;
        }),
        processedSeqs: mergeProcessedSeqs(
          state.processedSeqs,
          seqUpdates,
          state.devices,
          state.round,
        ),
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
        processedSeqs: mergeProcessedSeqs(
          state.processedSeqs,
          { [dedupeKey]: rpc.seq },
          state.devices,
          state.round,
        ),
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
        processedSeqs: mergeProcessedSeqs(
          state.processedSeqs,
          { [dedupeKey]: rpc.seq },
          state.devices,
          state.round,
        ),
      }),
      accepted: true,
    };
  }

  return { state, accepted: false, error: 'Unknown RPC type.' };
}
