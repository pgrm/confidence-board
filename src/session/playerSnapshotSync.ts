import {
  DEFAULT_TOKEN_VALUES,
  MAX_NAME_LENGTH,
  hasOwn,
  truncateCodePoints,
  type HostSnapshot,
  type Phase,
  type RoundMode,
  type SnapshotPlayer,
} from '../engine/types';
import { isHostSnapshot } from '../protocol/qrCodec';
import type { PlayerSession } from '../protocol/storage';

export interface OwnedSeatView extends SnapshotPlayer {
  pendingToken?: number;
}

export interface PlayerDerivedState {
  activeRound: number;
  activeMode: RoundMode;
  activePhase: Phase;
  currentRoundKey: string;
  useManual: boolean;
}

export function flushPendingTokensIntoUsed(
  localUsed: Record<string, number[]>,
  pending: PlayerSession['pendingBetTokens'],
): Record<string, number[]> {
  if (!pending) return localUsed;
  const next = { ...localUsed };
  for (const [pid, tok] of Object.entries(pending.byPlayerId)) {
    const existing = next[pid] ?? [];
    if (!existing.includes(tok)) {
      next[pid] = [...existing, tok];
    }
  }
  return next;
}

export function computePlayerDerived(s: PlayerSession): PlayerDerivedState {
  const snap = s.snapshot;
  const useManual =
    Boolean(s.manualOverrideActive) ||
    !snap ||
    snap.phase === 'lobby' ||
    snap.phase === 'mode_select';

  const activeRound =
    useManual && s.joined
      ? s.manualRound
      : snap && snap.round > 0
        ? snap.round
        : s.manualRound;

  const activeMode: RoundMode =
    useManual && s.joined ? s.manualMode : snap?.mode ?? s.manualMode;

  const activePhase: Phase = !s.joined
    ? 'lobby'
    : useManual
      ? s.manualPhase
      : snap!.phase;

  const currentRoundKey = `${activeRound}:${activeMode}:${activePhase}`;
  return { activeRound, activeMode, activePhase, currentRoundKey, useManual };
}

export function computeOwnedSeats(
  s: PlayerSession,
  activeRound: number,
  wasRegisteredOnHost: boolean,
): { ownedSeats: OwnedSeatView[]; takenOverAll: boolean; tokenValues: number[] } {
  const snap = s.snapshot;
  const tokenValues = snap?.config.tokenValues ?? DEFAULT_TOKEN_VALUES;
  const pendingMap =
    s.pendingBetTokens && s.pendingBetTokens.round === activeRound
      ? s.pendingBetTokens.byPlayerId
      : {};

  if (snap && s.joined) {
    const remoteOwned = snap.players.filter((p) => p.deviceId === s.deviceId);
    if (remoteOwned.length > 0) {
      return {
        ownedSeats: remoteOwned.map((p) => ({
          ...p,
          usedTokens: Array.from(
            new Set([...p.usedTokens, ...(s.localUsedTokens[p.id] ?? [])]),
          ),
          pendingToken: pendingMap[p.id],
        })),
        takenOverAll: false,
        tokenValues,
      };
    }
    if (snap.phase !== 'lobby') {
      const draftIds = new Set(s.seats.map((seat) => seat.id));
      const seatExistsOnHost = snap.players.some((p) => draftIds.has(p.id));
      if (seatExistsOnHost || wasRegisteredOnHost) {
        return { ownedSeats: [], takenOverAll: true, tokenValues };
      }
    }
  }

  return {
    ownedSeats: s.seats.map((seat) => ({
      id: seat.id,
      name: truncateCodePoints(seat.name.trim(), MAX_NAME_LENGTH).trim() || 'Player',
      color: seat.color,
      deviceId: s.deviceId,
      usedTokens: s.localUsedTokens[seat.id] ?? [],
      score: 0,
      pendingToken: pendingMap[seat.id],
    })),
    takenOverAll: false,
    tokenValues,
  };
}

export interface SnapshotMergeResult {
  error: string | null;
  nextSession?: PlayerSession;
  ownedChanged?: boolean;
  keepOwnedIds?: Set<string>;
  profileChangedByHost?: boolean;
  isNewGame?: boolean;
  nextGameNum?: number;
  registeredOnHost?: boolean;
  nextWasRegistered?: boolean;
  incomingRoom?: string;
}

export function mergeHostSnapshot(
  prev: PlayerSession,
  incoming: HostSnapshot,
  wasRegisteredOnHost: boolean,
): SnapshotMergeResult {
  if (!isHostSnapshot(incoming)) {
    return { error: 'Received malformed Host snapshot.' };
  }
  const incomingRoom = incoming.roomId.toUpperCase();

  if (prev.joined && prev.roomId && incomingRoom !== prev.roomId.toUpperCase()) {
    return { error: `Room mismatch: this QR is for ${incoming.roomId}, not ${prev.roomId}.` };
  }
  if (
    prev.snapshot &&
    incomingRoom === prev.snapshot.roomId.toUpperCase() &&
    incoming.rev < prev.snapshot.rev
  ) {
    return {
      error: `Ignored older sync QR (rev ${incoming.rev} < current rev ${prev.snapshot.rev}).`,
    };
  }

  const remoteOwned = incoming.players.filter((p) => p.deviceId === prev.deviceId);
  const registeredOnHost = remoteOwned.length > 0;
  const syncedSeats = registeredOnHost
    ? remoteOwned.map((p) => ({ id: p.id, name: p.name, color: p.color }))
    : prev.seats;
  const prevOwnedIds =
    prev.snapshot && prev.snapshot.phase !== 'lobby'
      ? prev.snapshot.players.filter((p) => p.deviceId === prev.deviceId).map((p) => p.id)
      : prev.seats.map((s) => s.id);
  const nextOwnedIds =
    incoming.phase !== 'lobby' || registeredOnHost
      ? remoteOwned.map((p) => p.id)
      : prev.seats.map((s) => s.id);

  const ownedChanged =
    prevOwnedIds.length !== nextOwnedIds.length ||
    prevOwnedIds.some((id) => !nextOwnedIds.includes(id));

  const prevGameNum = prev.snapshot?.gameNumber ?? 1;
  const nextGameNum = incoming.gameNumber ?? 1;
  const isNewGame =
    nextGameNum > prevGameNum ||
    (prev.snapshot?.phase === 'finished' &&
      (incoming.phase === 'lobby' || incoming.phase === 'mode_select'));

  const isSettledRound = incoming.phase === 'reveal' || incoming.phase === 'finished';
  const nextUsed: Record<string, number[]> = isNewGame ? {} : { ...prev.localUsedTokens };
  for (const p of incoming.players) {
    if (p.deviceId !== prev.deviceId || !hasOwn(p, 'id')) continue;
    if (isNewGame || isSettledRound || incoming.round > prev.manualRound) {
      nextUsed[p.id] = [...p.usedTokens];
    } else {
      const existing = nextUsed[p.id] ?? [];
      nextUsed[p.id] = Array.from(new Set([...existing, ...p.usedTokens]));
    }
  }

  const shouldClearPending =
    isNewGame ||
    (prev.pendingBetTokens &&
      (incoming.round > prev.pendingBetTokens.round ||
        (incoming.round === prev.pendingBetTokens.round && isSettledRound)));

  const profileChangedByHost =
    registeredOnHost &&
    (remoteOwned.length !== prev.seats.length ||
      remoteOwned.some((p) => {
        const local = prev.seats.find((s) => s.id === p.id);
        return (
          !local ||
          local.name !== p.name ||
          local.color.toLowerCase() !== p.color.toLowerCase()
        );
      }));

  const sameRoom = !prev.roomId || prev.roomId.toUpperCase() === incomingRoom;
  const nextWasRegistered =
    (sameRoom ? Boolean(prev.wasRegisteredOnHost || wasRegisteredOnHost) : false) ||
    registeredOnHost;

  const normalizedIncoming: HostSnapshot = { ...incoming, roomId: incomingRoom };
  const nextSession: PlayerSession = {
    ...prev,
    roomId: incomingRoom,
    seats: syncedSeats,
    snapshot: normalizedIncoming,
    localUsedTokens: nextUsed,
    pendingBetTokens: shouldClearPending ? undefined : prev.pendingBetTokens,
    manualOverrideActive: false,
    wasRegisteredOnHost: nextWasRegistered || undefined,
    manualRound: isNewGame
      ? Math.max(1, incoming.round)
      : incoming.round > 0
        ? incoming.round
        : prev.manualRound,
    manualMode: incoming.mode ?? prev.manualMode,
    manualPhase: incoming.phase === 'estimate' ? 'estimate' : 'bet',
  };

  return {
    error: null,
    nextSession,
    ownedChanged,
    keepOwnedIds: new Set(nextOwnedIds),
    profileChangedByHost,
    isNewGame,
    nextGameNum,
    registeredOnHost,
    nextWasRegistered,
    incomingRoom,
  };
}
