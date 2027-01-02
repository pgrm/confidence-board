import { normalizeColor, pickUniqueColor } from '../engine/helpers';
import { generateAuthToken, randomId } from '../engine/reducer';
import {
  HEX_COLOR_PATTERN,
  MAX_NAME_LENGTH,
  MAX_SEATS_PER_DEVICE,
  PLAYER_COLORS,
  isValidAuthToken,
  truncateCodePoints,
  type BetEntry,
  type ClientRpc,
  type EstimateEntry,
  type HostSnapshot,
  type Phase,
  type RemoteTransportKind,
  type RoundMode,
  type UpdateProfileRpc,
} from '../engine/types';
import { classifyConnectionFailure, recordDiagnosis } from '../protocol/diagnostics';
import { loadUserPreferences, saveUserPreferences } from '../protocol/preferences';
import { decodeRpcQr, encodeCombinedReturnQr, encodeRpcQr, isHostSnapshot } from '../protocol/qrCodec';
import { extractOfferPayload } from '../protocol/qrLink';
import { decompressSdp } from '../protocol/sdpCodec';
import {
  clearPlayerSession,
  savePlayerSession,
  type PlayerSeatDraft,
  type PlayerSession,
} from '../protocol/storage';
import type { PeerConnectionStatus } from '../protocol/transport';
import { AsyncAttemptGuard } from './asyncGuard';
import {
  defaultSessionDeps,
  type Banner,
  type PeerLike,
  type QrPayload,
  type SessionDeps,
} from './deps';
import {
  computeOwnedSeats,
  computePlayerDerived,
  flushPendingTokensIntoUsed,
  mergeHostSnapshot,
  type OwnedSeatView,
} from './playerSnapshotSync';

export type { OwnedSeatView };

export interface PlayerViewSnapshot {
  session: PlayerSession;
  ownedSeats: OwnedSeatView[];
  takenOverAll: boolean;
  activeRound: number;
  activeMode: RoundMode;
  activePhase: Phase;
  currentRoundKey: string;
  tokenValues: number[];
  rtcStatus: PeerConnectionStatus;
  isRtcOpen: boolean;
  needsReconnect: boolean;
  showDroppedBanner: boolean;
  answerQrToken: string | null;
  pendingOffer: { token: string; roomId?: string } | null;
  pendingSync: { token: string; snapshot: HostSnapshot } | null;
  lastBatchQr: QrPayload | null;
  lastProfileQr: QrPayload | null;
  draftEstimates: Record<string, EstimateEntry>;
  draftBets: Record<string, BetEntry>;
  banner: Banner | null;
}

export function createDefaultPlayerSession(
  idGen: (prefix: string, len?: number) => string = randomId,
  storage?: Parameters<typeof loadUserPreferences>[0],
): PlayerSession {
  const prefs = loadUserPreferences(storage);
  const seats: PlayerSeatDraft[] = prefs.playerSeats.map((s) => ({
    id: idGen('p', 6),
    name: s.name,
    color: s.color,
  }));
  return {
    v: 1,
    deviceId: idGen('d', 6),
    authToken: idGen('t', 24),
    deviceLabel: 'Player Phone',
    roomId: '',
    transport: 'qr',
    joined: false,
    seq: 1,
    seats: seats.length > 0 ? seats : [{ id: idGen('p', 6), name: '', color: PLAYER_COLORS[1] }],
    snapshot: null,
    localUsedTokens: {},
    manualOverrideActive: false,
    manualRound: 1,
    manualMode: 'true_false',
    manualPhase: 'bet',
  };
}

/**
 * Deep module owning all Player session state synchronously:
 * - Atomic monotonic RPC sequence counter
 * - Single WebRTC peer lifecycle (safe reconnect after reload, closes on switch to QR,
 *   sends JOIN_DEVICE only once per pairing)
 * - Strict snapshot roomId + rev monotonicity guards
 * - Seamless QR-RPC manual override even after scanning a Lobby/Mode Sync QR
 * - Editable pendingBetTokens flushed on ANY round advance (button, input, or snapshot)
 * - Detects full Host seat takeover cleanly instead of silently reverting to stale seats
 */
export class PlayerController {
  private readonly deps: SessionDeps;
  private readonly listeners = new Set<() => void>();
  private readonly joinGuard = new AsyncAttemptGuard();

  private session: PlayerSession;
  private peer: PeerLike | null = null;
  private connectTimerId: ReturnType<typeof setTimeout> | null = null;
  private hasSentJoinOnPeer = false;
  private wasRegisteredOnHost = false;
  private rtcStatus: PeerConnectionStatus = 'idle';
  private answerQrToken: string | null = null;
  private pendingOffer: { token: string; roomId?: string } | null = null;
  private pendingSync: { token: string; snapshot: HostSnapshot } | null = null;
  private lastBatchQr: QrPayload | null = null;
  private lastJoinQr: QrPayload | null = null;
  private lastProfileQr: QrPayload | null = null;
  private pendingProfileTargets: Record<string, { name: string; color: string }> | null = null;
  private pendingJoinAnswerToken: string | null = null;
  private pendingJoinProfileUpdate = false;
  private hasSubmittedRoundRpc = false;
  private draftEstimates: Record<string, EstimateEntry> = {};
  private draftBets: Record<string, BetEntry> = {};
  private prevRoundKey: string;
  private banner: Banner | null = null;
  private cachedSnapshot: PlayerViewSnapshot;

  constructor(initialSession: PlayerSession, deps: Partial<SessionDeps> = {}) {
    this.deps = { ...defaultSessionDeps, ...deps };
    this.session = {
      ...initialSession,
      authToken: isValidAuthToken(initialSession.authToken)
        ? initialSession.authToken
        : generateAuthToken(),
    };
    const snapHasDevice = Boolean(
      this.session.snapshot?.players.some((p) => p.deviceId === this.session.deviceId),
    );
    this.wasRegisteredOnHost = Boolean(this.session.wasRegisteredOnHost) || snapHasDevice;
    if (this.wasRegisteredOnHost && !this.session.wasRegisteredOnHost) {
      this.session = { ...this.session, wasRegisteredOnHost: true };
    }
    this.prevRoundKey = this.computeRoundKey(this.session);
    this.cachedSnapshot = this.buildViewSnapshot();
    savePlayerSession(this.session, this.deps.storage);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getViewSnapshot = (): PlayerViewSnapshot => this.cachedSnapshot;

  private computeRoundKey(s: PlayerSession): string {
    return computePlayerDerived(s).currentRoundKey;
  }

  private buildViewSnapshot(): PlayerViewSnapshot {
    const s = this.session;
    const { activeRound, activeMode, activePhase, currentRoundKey } = computePlayerDerived(s);
    const { ownedSeats, takenOverAll, tokenValues } = computeOwnedSeats(
      s,
      activeRound,
      this.wasRegisteredOnHost,
    );

    const isRtcOpen = s.transport === 'webrtc' && this.rtcStatus === 'open';
    const needsReconnect = s.joined && s.transport === 'webrtc' && !isRtcOpen;
    const showDroppedBanner =
      s.joined &&
      s.transport === 'webrtc' &&
      this.rtcStatus !== 'open' &&
      this.rtcStatus !== 'idle';

    // Only fall back to Join QR before any round RPC has been submitted
    const effectiveLastQr =
      this.lastBatchQr ?? (!this.hasSubmittedRoundRpc && activeRound <= 1 ? this.lastJoinQr : null);

    return {
      session: s,
      ownedSeats,
      takenOverAll,
      activeRound,
      activeMode,
      activePhase,
      currentRoundKey,
      tokenValues,
      rtcStatus: this.rtcStatus,
      isRtcOpen,
      needsReconnect,
      showDroppedBanner,
      answerQrToken: this.answerQrToken,
      pendingOffer: this.pendingOffer,
      pendingSync: this.pendingSync,
      lastBatchQr: effectiveLastQr,
      lastProfileQr: this.lastProfileQr,
      draftEstimates: this.draftEstimates,
      draftBets: this.draftBets,
      banner: this.banner,
    };
  }

  private emit(): void {
    if (this.joinGuard.isDisposed()) return;
    this.cachedSnapshot = this.buildViewSnapshot();
    for (const listener of this.listeners) listener();
  }

  private updateSession(next: PlayerSession): void {
    const prevKey = this.prevRoundKey;
    this.session = next;
    savePlayerSession(this.session, this.deps.storage);

    const nextKey = this.computeRoundKey(this.session);
    if (nextKey !== prevKey) {
      this.prevRoundKey = nextKey;
      // Do NOT wipe drafts/QR on the initial pre-join -> joined lobby transition
      const wasPreJoin = prevKey.endsWith(':lobby');
      if (!wasPreJoin) {
        this.draftEstimates = {};
        this.draftBets = {};
        this.lastBatchQr = null;
      }
    }
    this.emit();
  }

  private nextSeq(): number {
    const seq = this.session.seq;
    this.session = { ...this.session, seq: seq + 1 };
    savePlayerSession(this.session, this.deps.storage);
    return seq;
  }

  private flash(kind: Banner['kind'], text: string, showDiagnostics = false): void {
    this.banner = showDiagnostics ? { kind, text, showDiagnostics } : { kind, text };
    this.emit();
  }

  dismissBanner(): void {
    if (!this.banner) return;
    this.banner = null;
    this.emit();
  }

  flashError(text: string): void {
    this.flash('error', text);
  }

  // ---------------------------------------------------------------------------
  // Pre-join Seat Setup & Offline Manual Controls
  // ---------------------------------------------------------------------------

  setRoomId(roomId: string): void {
    const nextRoom = roomId.toUpperCase().slice(0, 6);
    if (!this.session.joined && nextRoom !== this.session.roomId) {
      this.cancelPendingJoinAttempt();
    }
    if (
      this.pendingOffer?.roomId &&
      this.pendingOffer.roomId.toUpperCase() !== nextRoom
    ) {
      this.pendingOffer = null;
    }
    const clearPreJoinSnap =
      !this.session.joined &&
      this.session.snapshot &&
      this.session.snapshot.roomId.toUpperCase() !== nextRoom;
    this.updateSession({
      ...this.session,
      roomId: nextRoom,
      ...(clearPreJoinSnap ? { snapshot: null } : {}),
    });
  }

  private persistSeatPrefs(seats: PlayerSeatDraft[]): void {
    saveUserPreferences(
      { playerSeats: seats.map((s) => ({ name: s.name, color: s.color })) },
      this.deps.storage,
    );
  }

  addSeatDraft(): void {
    if (this.session.joined || this.session.seats.length >= MAX_SEATS_PER_DEVICE) return;
    this.cancelPendingJoinAttempt();
    const used = new Set(this.session.seats.map((s) => normalizeColor(s.color)));
    const nextColor = pickUniqueColor(used);
    const nextSeats = [
      ...this.session.seats,
      { id: this.deps.ids.nextId('p', 6), name: '', color: nextColor },
    ];
    this.persistSeatPrefs(nextSeats);
    this.updateSession({
      ...this.session,
      seats: nextSeats,
    });
  }

  updateSeatDraft(idx: number, patch: Partial<PlayerSeatDraft>): void {
    if (this.session.joined) return;
    if (idx < 0 || idx >= this.session.seats.length) return;
    if (patch.color !== undefined) {
      const norm = normalizeColor(patch.color);
      const conflict = this.session.seats.some(
        (s, i) => i !== idx && normalizeColor(s.color) === norm,
      );
      if (conflict) {
        this.flash('warn', 'Each player on this phone needs a different color.');
        return;
      }
    }
    this.cancelPendingJoinAttempt();
    const next = [...this.session.seats];
    const sanitizedPatch: Partial<PlayerSeatDraft> =
      patch.name !== undefined
        ? { ...patch, name: truncateCodePoints(patch.name, MAX_NAME_LENGTH) }
        : patch;
    next[idx] = { ...next[idx]!, ...sanitizedPatch };
    this.persistSeatPrefs(next);
    this.updateSession({ ...this.session, seats: next });
  }

  updateOwnedProfiles(
    updates: Array<{ id: string; name: string; color: string }>,
  ): { error: string | null; qr?: QrPayload } {
    if (!this.session.joined) {
      return { error: 'Join a table first.' };
    }
    if (updates.length === 0) {
      return { error: 'No seats to update.' };
    }

    const updateMap = new Map<string, { id: string; name: string; color: string }>();
    const updateIds = new Set(updates.map((u) => u.id));
    const snapOthers = (this.session.snapshot?.players ?? []).filter((p) => !updateIds.has(p.id));
    const baseOthers = this.wasRegisteredOnHost
      ? snapOthers
      : [
          ...snapOthers,
          ...this.session.seats.filter(
            (s) => !updateIds.has(s.id) && !snapOthers.some((p) => p.id === s.id),
          ),
        ];
    const otherPlayers = baseOthers.map((p) => {
      const pending = this.pendingProfileTargets?.[p.id];
      return pending && !updateIds.has(p.id)
        ? { ...p, name: pending.name, color: pending.color }
        : p;
    });
    const otherTableColors = new Set(otherPlayers.map((p) => normalizeColor(p.color)));
    const usedInBatch = new Set<string>(otherTableColors);

    for (const raw of updates) {
      const cleanName = truncateCodePoints(raw.name.trim(), MAX_NAME_LENGTH).trim();
      if (!cleanName) {
        return { error: 'Player name cannot be empty.' };
      }
      if (!HEX_COLOR_PATTERN.test(raw.color)) {
        return { error: 'Please pick a valid color.' };
      }
      const norm = normalizeColor(raw.color);
      if (usedInBatch.has(norm)) {
        const owner = otherPlayers.find((p) => normalizeColor(p.color) === norm);
        return {
          error: owner
            ? `That color is already taken by ${owner.name}.`
            : 'Each player needs a different color.',
        };
      }
      usedInBatch.add(norm);
      updateMap.set(raw.id, { id: raw.id, name: cleanName, color: raw.color });
    }

    const isPreRegJoinEdit =
      !this.wasRegisteredOnHost &&
      !this.hasSubmittedRoundRpc &&
      Boolean(this.lastJoinQr) &&
      !(this.peer?.isOpen && this.session.transport === 'webrtc');

    const seatIdSet = new Set(this.session.seats.map((s) => s.id));
    const mergedTargets: Record<string, { name: string; color: string }> = {};
    if (!isPreRegJoinEdit && this.pendingProfileTargets) {
      for (const [pid, target] of Object.entries(this.pendingProfileTargets)) {
        if (seatIdSet.has(pid)) mergedTargets[pid] = target;
      }
    }
    for (const [pid, p] of updateMap.entries()) {
      mergedTargets[pid] = { name: p.name, color: p.color };
    }

    if (!isPreRegJoinEdit && this.pendingProfileTargets) {
      const mergedIds = new Set(Object.keys(mergedTargets));
      const externalPlayers = (this.session.snapshot?.players ?? []).filter(
        (p) => !mergedIds.has(p.id),
      );
      const seenMergedColors = new Set<string>(
        externalPlayers.map((p) => normalizeColor(p.color)),
      );
      for (const patch of updateMap.values()) {
        seenMergedColors.add(normalizeColor(patch.color));
      }
      for (const [pid, target] of Object.entries(mergedTargets)) {
        if (updateIds.has(pid)) continue;
        const norm = normalizeColor(target.color);
        if (seenMergedColors.has(norm)) {
          const owner = externalPlayers.find((p) => normalizeColor(p.color) === norm);
          return {
            error: owner
              ? `Pending color for ${target.name} is already taken by ${owner.name}. Edit ${target.name} to pick another color.`
              : `Pending color for ${target.name} conflicts with another player.`,
          };
        }
        seenMergedColors.add(norm);
      }
    }

    const nextSeats = this.session.seats.map((s) => {
      const patch = updateMap.get(s.id);
      return patch ? { ...s, name: patch.name, color: patch.color } : s;
    });
    this.persistSeatPrefs(nextSeats);
    const nextSnap = this.session.snapshot
      ? {
          ...this.session.snapshot,
          players: this.session.snapshot.players.map((p) => {
            const patch = updateMap.get(p.id);
            return patch ? { ...p, name: patch.name, color: patch.color } : p;
          }),
        }
      : null;

    this.updateSession({
      ...this.session,
      seats: nextSeats,
      ...(nextSnap ? { snapshot: nextSnap } : {}),
    });

    // Before the Host registers this device (and before any round RPC), regenerate the Join/Return QR so edits are not rejected as unknown device
    if (isPreRegJoinEdit) {
      const joinRpc = this.buildJoinRpc('qr', { profileUpdate: true });
      const hasPendingAnswer = Boolean(
        this.pendingJoinAnswerToken && this.peer && !this.peer.isOpen,
      );
      const qr: QrPayload = hasPendingAnswer
        ? {
            title: 'Show Return QR to Host',
            subtitle:
              'Updated name & color — Host scans this once to join and connect Live Wi-Fi.',
            value: encodeCombinedReturnQr(joinRpc, this.pendingJoinAnswerToken!),
            kind: 'join_return',
          }
        : {
            title: 'Show Return QR to Host',
            subtitle: `Updated name & color — show this Offline QR to register ${nextSeats.map((s) => s.name).join(', ')}.`,
            value: encodeRpcQr(joinRpc),
            kind: 'join_return',
          };
      this.lastJoinQr = qr;
      this.pendingJoinProfileUpdate = true;
      this.lastProfileQr = null;
      this.pendingProfileTargets = null;
      this.flash('success', 'Updated Join QR with your new name & color!');
      return { error: null, qr };
    }

    const rpc: UpdateProfileRpc = {
      v: 1,
      roomId: this.session.roomId,
      deviceId: this.session.deviceId,
      seq: this.nextSeq(),
      authToken: this.session.authToken,
      type: 'UPDATE_PROFILE',
      players: Object.entries(mergedTargets).map(([id, p]) => ({
        id,
        name: p.name,
        color: p.color,
      })),
    };

    const qr: QrPayload = {
      title: 'Show Profile Update QR to Host',
      subtitle: 'Updates your name and color on the Host board.',
      value: encodeRpcQr(rpc),
      kind: 'rpc',
    };
    this.lastProfileQr = qr;
    this.pendingProfileTargets = mergedTargets;

    if (this.peer?.isOpen && this.session.transport === 'webrtc') {
      if (this.peer.send(rpc)) {
        // Retain retry QR & pending targets until a Host snapshot confirms the edit
        this.flash('success', 'Updated name & color!');
        return { error: null };
      }
      this.flash('warn', 'Live Wi-Fi hiccup — show this QR to the Host to update.');
    }

    this.emit();
    return { error: null, qr };
  }

  removeSeatDraft(idx: number): void {
    if (this.session.joined || this.session.seats.length <= 1) return;
    this.cancelPendingJoinAttempt();
    const nextSeats = this.session.seats.filter((_, i) => i !== idx);
    this.persistSeatPrefs(nextSeats);
    this.updateSession({
      ...this.session,
      seats: nextSeats,
    });
  }

  setManualConfig(
    patch: Partial<Pick<PlayerSession, 'manualRound' | 'manualMode' | 'manualPhase'>>,
  ): void {
    let nextUsed = this.session.localUsedTokens;
    let nextPending = this.session.pendingBetTokens;
    const nextRound =
      patch.manualRound !== undefined && Number.isSafeInteger(patch.manualRound)
        ? Math.max(1, patch.manualRound)
        : this.session.manualRound;
    let nextMode = patch.manualMode ?? this.session.manualMode;
    let nextPhase = patch.manualPhase ?? this.session.manualPhase;

    // Flush pending tokens whenever manualRound moves past pendingBetTokens.round
    if (nextPending && nextRound !== nextPending.round) {
      nextUsed = flushPendingTokensIntoUsed(nextUsed, nextPending);
      nextPending = undefined;
    }

    // Auto-select Phase 1 ('estimate') when switching TO Number Line without explicit phase
    if (patch.manualMode === 'number_line' && patch.manualPhase === undefined && this.session.manualMode !== 'number_line') {
      nextPhase = 'estimate';
    } else if (patch.manualMode && patch.manualMode !== 'number_line' && patch.manualPhase === undefined) {
      nextPhase = 'bet';
    }

    this.updateSession({
      ...this.session,
      localUsedTokens: nextUsed,
      pendingBetTokens: nextPending,
      manualOverrideActive: true,
      manualRound: nextRound,
      manualMode: nextMode,
      manualPhase: nextPhase,
    });
  }

  advanceManualRound(): void {
    const maxRounds = this.cachedSnapshot.tokenValues.length;
    const nextRound = Math.min(maxRounds, this.cachedSnapshot.activeRound + 1);
    if (nextRound === this.cachedSnapshot.activeRound) return;
    const nextUsed = flushPendingTokensIntoUsed(
      this.session.localUsedTokens,
      this.session.pendingBetTokens,
    );
    const nextPhase = this.session.manualMode === 'number_line' ? 'estimate' : 'bet';
    this.updateSession({
      ...this.session,
      localUsedTokens: nextUsed,
      pendingBetTokens: undefined,
      manualOverrideActive: true,
      manualRound: nextRound,
      manualPhase: nextPhase,
    });
  }

  // ---------------------------------------------------------------------------
  // Host Snapshot Sync (Monotonic rev + roomId guard)
  // ---------------------------------------------------------------------------

  ingestHostSyncQr(raw: string): string | null {
    try {
      const decoded = decodeRpcQr(raw);
      if (!isHostSnapshot(decoded)) {
        return 'That is not a Host Sync QR code.';
      }
      return this.applySnapshot(decoded);
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid sync QR code.';
    }
  }

  private applySnapshot(incoming: HostSnapshot): string | null {
    const prevSnap = this.session.snapshot;
    const merged = mergeHostSnapshot(this.session, incoming, this.wasRegisteredOnHost);
    if (merged.error || !merged.nextSession) {
      return merged.error ?? 'Received malformed Host snapshot.';
    }

    let shouldRegenProfileQr = false;
    if (merged.ownedChanged && merged.keepOwnedIds) {
      this.lastBatchQr = null;
      const keep = merged.keepOwnedIds;
      if (this.pendingProfileTargets) {
        const prevCount = Object.keys(this.pendingProfileTargets).length;
        const survivingEntries = Object.entries(this.pendingProfileTargets).filter(([pid]) =>
          keep.has(pid),
        );
        if (survivingEntries.length === 0) {
          this.lastProfileQr = null;
          this.pendingProfileTargets = null;
        } else {
          this.pendingProfileTargets = Object.fromEntries(survivingEntries);
          if (survivingEntries.length < prevCount) {
            shouldRegenProfileQr = true;
          }
        }
      }
      this.draftBets = Object.fromEntries(
        Object.entries(this.draftBets).filter(([pid]) => keep.has(pid)),
      );
      this.draftEstimates = Object.fromEntries(
        Object.entries(this.draftEstimates).filter(([pid]) => keep.has(pid)),
      );
    }

    if (merged.isNewGame) {
      this.draftEstimates = {};
      this.draftBets = {};
      this.lastBatchQr = null;
      this.lastProfileQr = null;
      this.pendingProfileTargets = null;
      this.pendingJoinProfileUpdate = false;
      this.hasSubmittedRoundRpc = false;
      shouldRegenProfileQr = false;
    }

    this.wasRegisteredOnHost = Boolean(merged.nextWasRegistered);
    if (merged.registeredOnHost) {
      this.lastJoinQr = null;
      this.pendingJoinAnswerToken = null;
      this.pendingJoinProfileUpdate = false;
    }
    if (
      this.pendingOffer?.roomId &&
      merged.incomingRoom &&
      this.pendingOffer.roomId.toUpperCase() !== merged.incomingRoom
    ) {
      this.pendingOffer = null;
    }

    const revertedOnSameRev = Boolean(
      prevSnap && incoming.rev === prevSnap.rev && merged.profileChangedByHost,
    );
    // Remove confirmed targets individually; retain only unconfirmed targets across unrelated/same-rev syncs
    if (this.pendingProfileTargets !== null) {
      const prevCount = Object.keys(this.pendingProfileTargets).length;
      const unconfirmedEntries = Object.entries(this.pendingProfileTargets).filter(([pid, target]) => {
        const pl = incoming.players.find((x) => x.id === pid);
        return !(
          Boolean(pl) &&
          pl!.name === target.name &&
          normalizeColor(pl!.color) === normalizeColor(target.color)
        );
      });
      if (unconfirmedEntries.length === 0) {
        this.lastProfileQr = null;
        this.pendingProfileTargets = null;
        shouldRegenProfileQr = false;
      } else if (unconfirmedEntries.length < prevCount) {
        this.pendingProfileTargets = Object.fromEntries(unconfirmedEntries);
        shouldRegenProfileQr = true;
      }
    }

    // Install merged session BEFORE nextSeq() and emit ONCE with the regenerated QR & incremented seq
    this.session = merged.nextSession;

    if (shouldRegenProfileQr && this.pendingProfileTargets) {
      const survivingEntries = Object.entries(this.pendingProfileTargets);
      const regenRpc: UpdateProfileRpc = {
        v: 1,
        roomId: this.session.roomId,
        deviceId: this.session.deviceId,
        seq: this.nextSeq(),
        authToken: this.session.authToken,
        type: 'UPDATE_PROFILE',
        players: survivingEntries.map(([id, p]) => ({
          id,
          name: p.name,
          color: p.color,
        })),
      };
      this.lastProfileQr = {
        title: 'Show Profile Update QR to Host',
        subtitle: 'Updates your name and color on the Host board.',
        value: encodeRpcQr(regenRpc),
        kind: 'rpc',
      };
    }

    this.updateSession(this.session);

    this.flash(
      revertedOnSameRev ? 'warn' : 'success',
      revertedOnSameRev
        ? "Synced with Host — a name or color change wasn't accepted (color may already be taken)."
        : merged.isNewGame
          ? `Game ${merged.nextGameNum} ready! Tokens reset.`
          : `Synced! Round ${incoming.round || 'Lobby'} · ${incoming.phase.replace('_', ' ')}`,
    );
    return null;
  }

  // ---------------------------------------------------------------------------
  // Transport & Pairing
  // ---------------------------------------------------------------------------

  private buildJoinRpc(
    transport: RemoteTransportKind,
    opts?: { profileUpdate?: boolean },
  ): Extract<ClientRpc, { type: 'JOIN_DEVICE' }> {
    // When reconnecting after Round 1, send only seats still owned by this device in snapshot
    const activeOwned =
      this.session.joined && this.session.snapshot && this.session.snapshot.phase !== 'lobby'
        ? this.session.snapshot.players
            .filter((p) => p.deviceId === this.session.deviceId)
            .map((p) => ({ id: p.id, name: p.name, color: p.color }))
        : null;

    const cleanSeats =
      activeOwned && activeOwned.length > 0
        ? activeOwned
        : this.session.seats.map((s, i) => ({
            id: s.id,
            name: truncateCodePoints(s.name.trim(), MAX_NAME_LENGTH).trim() || `Player ${i + 1}`,
            color: s.color,
          }));
    const label =
      cleanSeats.length > 1
        ? truncateCodePoints(`${cleanSeats.map((s) => s.name).join(' + ')} Phone`, 64)
        : cleanSeats[0]!.name;
    return {
      v: 1,
      roomId: this.session.roomId.trim().toUpperCase(),
      deviceId: this.session.deviceId,
      seq: this.nextSeq(),
      authToken: this.session.authToken,
      type: 'JOIN_DEVICE',
      transport,
      label,
      players: cleanSeats,
      ...(opts?.profileUpdate ? { profileUpdate: true } : {}),
    };
  }

  /**
   * Unified single-QR join flow:
   * - If a Host Offer is loaded and WebRTC is supported, emits a Combined Return QR (`C1:E1... . W1:...`)
   *   so one scan by the Host joins immediately in Offline QR mode AND upgrades to Live Wi-Fi in background.
   * - If WebRTC is unsupported or ICE gathering fails, falls back seamlessly to plain Offline QR (`E1:...`)
   *   and records an anonymized ConnectionDiagnosis.
   */
  async joinUnified(): Promise<QrPayload | null> {
    const cleanRoom = (this.pendingOffer?.roomId || this.session.roomId).trim().toUpperCase();
    if (!cleanRoom) {
      this.flash('error', 'Scan the Host Join QR or enter the 6-character Room Code first.');
      return null;
    }

    if (!this.pendingOffer) {
      return this.joinViaQr();
    }

    const { token: offerToken, roomId: offerRoomId } = this.pendingOffer;
    if (!this.deps.peers.isSupported()) {
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: false,
          stage: 'support',
          now: this.deps.clock.now(),
        }),
      );
      const qr = this.joinViaQr();
      this.flash(
        'warn',
        'Live Wi-Fi is unsupported in this browser — show this Offline QR to join.',
        true,
      );
      return qr;
    }

    const cleanSeats = this.session.seats.map((s, i) => ({
      id: s.id,
      name: s.name.trim() || `Player ${i + 1}`,
      color: s.color,
    }));
    if (cleanSeats.length === 0) {
      this.flash('error', 'Add at least 1 seat first.');
      return null;
    }

    const targetRoom = (offerRoomId || cleanRoom).toUpperCase();
    const clearPreJoinSnap =
      !this.session.joined &&
      this.session.snapshot &&
      this.session.snapshot.roomId.toUpperCase() !== targetRoom;
    this.session = {
      ...this.session,
      roomId: targetRoom,
      seats: cleanSeats,
      ...(clearPreJoinSnap ? { snapshot: null } : {}),
    };
    this.persistSeatPrefs(cleanSeats);

    let peer: PeerLike;
    try {
      peer = this.deps.peers.create({
        onStatus: (status) => {
          if (this.joinGuard.isDisposed() || this.peer !== peer) return;
          this.rtcStatus = status;

          if (status === 'open') {
            this.clearConnectTimer();
            this.answerQrToken = null;
            this.pendingJoinAnswerToken = null;
            this.session = {
              ...this.session,
              roomId: targetRoom,
              transport: 'webrtc',
              joined: true,
            };
            savePlayerSession(this.session, this.deps.storage);
            this.flash('success', 'Connected over Live Wi-Fi!');
          } else if (status === 'failed' || status === 'disconnected' || status === 'closed') {
            if (this.connectTimerId) {
              if (status === 'disconnected') {
                // Keep pre-connect peer alive across transient disconnected until ICE fails or closes
                this.emit();
                return;
              }
              this.clearConnectTimer();
              const stats = peer.getDiagnostics?.().candidateStats ?? null;
              this.peer = null;
              this.pendingJoinAnswerToken = null;
              peer.close(false, 'join_ice_failed');
              recordDiagnosis(
                classifyConnectionFailure({
                  webrtcSupported: true,
                  stage: 'ice_failed',
                  candidateStats: stats,
                  errorMessage: `Player WebRTC transitioned to ${status}`,
                  now: this.deps.clock.now(),
                }),
              );
              this.flash(
                'warn',
                "Live Wi-Fi couldn't connect — continuing smoothly in Offline QR mode.",
                true,
              );
            } else if (this.session.transport === 'webrtc') {
              this.flash('warn', 'Live Wi-Fi dropped — you can still send any pick via Offline QR.');
            }
          }
          this.emit();
        },
        onMessage: (msg) => {
          if (this.joinGuard.isDisposed() || this.peer !== peer) return;
          if (isHostSnapshot(msg)) {
            this.applySnapshot(msg);
          }
        },
        onWarning: () => {
          if (this.joinGuard.isDisposed() || this.peer !== peer) return;
          this.flash('warn', 'Ignored malformed message over Live Wi-Fi.');
        },
        onError: (err) => {
          if (this.joinGuard.isDisposed() || this.peer !== peer) return;
          if (this.connectTimerId || this.session.transport !== 'webrtc') {
            const stats = peer.getDiagnostics?.().candidateStats ?? null;
            recordDiagnosis(
              classifyConnectionFailure({
                webrtcSupported: true,
                stage: 'sdp_or_api',
                candidateStats: stats,
                errorMessage: err.message,
                now: this.deps.clock.now(),
              }),
            );
            this.flash('warn', 'Live Wi-Fi error — continuing in Offline QR mode.', true);
          } else {
            this.flash('warn', 'Live Wi-Fi hiccup — you can still send any pick via Offline QR.');
          }
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to initialize WebRTC.';
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: this.deps.peers.isSupported(),
          stage: 'sdp_or_api',
          errorMessage: msg,
          now: this.deps.clock.now(),
        }),
      );
      const qr = this.joinViaQr();
      this.flash(
        'warn',
        'Live Wi-Fi could not start — show this Offline QR to join.',
        true,
      );
      return qr;
    }

    const previousPeer = this.peer;
    const attemptGen = this.joinGuard.begin();
    this.peer = peer;
    this.pendingJoinAnswerToken = null;
    this.hasSentJoinOnPeer = true; // Host registers from the C1: combined Return QR itself

    let answerToken: string;
    try {
      answerToken = await peer.acceptOfferAndCreateAnswer(offerToken);
      if (!this.joinGuard.isCurrent(attemptGen) || this.peer !== peer) {
        peer.close(false, 'join_superseded');
        return null;
      }
      previousPeer?.close(false, 'replaced_by_join');
    } catch (err) {
      const superseded = !this.joinGuard.isCurrent(attemptGen) || this.peer !== peer;
      peer.close(false, superseded ? 'join_superseded' : 'join_error');
      if (superseded) {
        return null;
      }
      this.peer = previousPeer;
      if (!previousPeer) this.rtcStatus = 'idle';
      const msg = err instanceof Error ? err.message : 'Failed to prepare WebRTC answer.';
      const stats = peer.getDiagnostics?.().candidateStats ?? null;
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: true,
          stage: /no local wi-fi udp candidates/i.test(msg) ? 'gather' : 'sdp_or_api',
          candidateStats: stats,
          errorMessage: msg,
          now: this.deps.clock.now(),
        }),
      );
      const qr = this.joinViaQr();
      this.flash(
        'warn',
        'Live Wi-Fi unavailable here — show this Offline QR to join.',
        true,
      );
      return qr;
    }

    this.session = {
      ...this.session,
      roomId: targetRoom,
      transport: 'qr',
      joined: true,
      seats: cleanSeats,
    };
    const joinRpc = this.buildJoinRpc('qr');
    const combinedValue = encodeCombinedReturnQr(joinRpc, answerToken);
    const qrPayload: QrPayload = {
      title: 'Show Return QR to Host',
      subtitle:
        'Host scans this once — you join immediately, and Live Wi-Fi connects automatically if available.',
      value: combinedValue,
      kind: 'join_return',
    };
    this.pendingOffer = null;
    this.pendingSync = null;
    this.pendingJoinAnswerToken = answerToken;
    this.pendingJoinProfileUpdate = false;
    this.lastJoinQr = qrPayload;
    this.lastProfileQr = null;
    this.pendingProfileTargets = null;
    this.updateSession(this.session);

    // Long pre-scan safety cap (120s) so Host taking >14s to aim camera never kills a valid Answer
    this.clearConnectTimer();
    this.connectTimerId = setTimeout(() => {
      this.connectTimerId = null;
      if (!this.joinGuard.isDisposed() && this.peer === peer && !peer.isOpen) {
        peer.close();
        this.peer = null;
        this.pendingJoinAnswerToken = null;
        this.rtcStatus = 'idle';
        this.flash(
          'warn',
          'Continuing in Offline QR mode — Live Wi-Fi offer expired before connecting.',
        );
      }
    }, 120000);

    return qrPayload;
  }

  private clearConnectTimer(): void {
    if (this.connectTimerId) {
      clearTimeout(this.connectTimerId);
      this.connectTimerId = null;
    }
  }

  private cancelPendingJoinAttempt(): void {
    this.joinGuard.invalidate();
    this.pendingJoinAnswerToken = null;
    if (this.peer && !this.peer.isOpen) {
      this.clearConnectTimer();
      const pendingPeer = this.peer;
      this.peer = null;
      this.rtcStatus = 'idle';
      pendingPeer.close(false, 'input_changed');
    }
  }

  joinViaQr(): QrPayload | null {
    const cleanRoom = this.session.roomId.trim().toUpperCase();
    if (!cleanRoom) {
      this.flash('error', 'Enter the 6-character Room Code from the Host phone (or scan Host QR).');
      return null;
    }
    const cleanSeats = this.session.seats.map((s, i) => ({
      id: s.id,
      name: s.name.trim() || `Player ${i + 1}`,
      color: s.color,
    }));

    const clearPreJoinSnap =
      !this.session.joined &&
      this.session.snapshot &&
      this.session.snapshot.roomId.toUpperCase() !== cleanRoom;
    const nextSession: PlayerSession = {
      ...this.session,
      roomId: cleanRoom,
      transport: 'qr',
      joined: true,
      seats: cleanSeats,
      ...(clearPreJoinSnap ? { snapshot: null } : {}),
    };
    this.cancelPendingJoinAttempt();
    this.pendingOffer = null;
    this.pendingSync = null;
    this.pendingJoinAnswerToken = null;
    this.pendingJoinProfileUpdate = false;
    this.lastProfileQr = null;
    this.pendingProfileTargets = null;
    this.session = nextSession;
    const rpc = this.buildJoinRpc('qr');
    const qrPayload: QrPayload = {
      title: 'Show Return QR to Host',
      subtitle: `Show this Offline QR to the Host to register ${cleanSeats.map((s) => s.name).join(', ')}.`,
      value: encodeRpcQr(rpc),
      kind: 'join_return',
    };
    this.lastJoinQr = qrPayload;
    this.updateSession(this.session);
    return qrPayload;
  }

  setPendingOffer(offer: { token: string; roomId?: string } | null): void {
    if (!this.session.joined) {
      this.cancelPendingJoinAttempt();
    }
    this.pendingOffer = offer
      ? offer.roomId
        ? { token: offer.token.trim(), roomId: offer.roomId.trim().toUpperCase() }
        : { token: offer.token.trim() }
      : null;
    if (offer && this.banner?.kind === 'error') {
      this.banner = null;
    }
    if (!this.session.joined && offer?.roomId) {
      const cleanRoom = offer.roomId.trim().toUpperCase();
      const clearSnap =
        this.session.snapshot && this.session.snapshot.roomId.toUpperCase() !== cleanRoom;
      if (this.session.roomId !== cleanRoom || clearSnap) {
        this.session = {
          ...this.session,
          roomId: cleanRoom,
          ...(clearSnap ? { snapshot: null } : {}),
        };
        savePlayerSession(this.session, this.deps.storage);
      }
    }
    this.emit();
  }

  stagePendingSync(rawToken: string): string | null {
    try {
      const decoded = decodeRpcQr(rawToken);
      if (!isHostSnapshot(decoded)) {
        return 'That is not a Host Sync QR code.';
      }
      if (
        this.session.joined &&
        this.session.roomId &&
        decoded.roomId.toUpperCase() !== this.session.roomId.toUpperCase()
      ) {
        return `Room mismatch: this sync link is for ${decoded.roomId}, not ${this.session.roomId}.`;
      }
      this.pendingSync = { token: rawToken, snapshot: decoded };
      this.emit();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid sync link.';
    }
  }

  clearPendingSync(): void {
    if (!this.pendingSync) return;
    this.pendingSync = null;
    this.emit();
  }

  applyPendingSync(): string | null {
    if (!this.pendingSync) return null;
    const { snapshot } = this.pendingSync;
    this.pendingSync = null;
    const err = this.applySnapshot(snapshot);
    if (err) this.flash('error', err);
    else this.emit();
    return err;
  }

  async acceptPendingOffer(): Promise<string | null> {
    if (!this.pendingOffer) return 'No pending Wi-Fi offer to accept.';
    const { token, roomId } = this.pendingOffer;
    if (!this.session.joined && roomId && !this.session.roomId.trim()) {
      this.session = { ...this.session, roomId };
      savePlayerSession(this.session, this.deps.storage);
    }
    const err = await this.acceptOfferQr(token, roomId);
    if (err) {
      this.flash('error', err);
    }
    return err;
  }

  async acceptOfferQr(raw: string, explicitRoomId?: string): Promise<string | null> {
    if (!this.deps.peers.isSupported()) {
      return 'Live Wi-Fi is unavailable in this browser. Use Offline QR instead.';
    }
    const extracted = extractOfferPayload(raw);
    const offerToken = extracted ? extracted.token : raw.trim();
    const offerRoomId = (extracted?.roomId ?? explicitRoomId)?.trim().toUpperCase() || undefined;

    if (
      this.session.joined &&
      this.session.roomId &&
      offerRoomId &&
      offerRoomId !== this.session.roomId.toUpperCase()
    ) {
      return `Offer QR is for room ${offerRoomId}, not your current room ${this.session.roomId}.`;
    }

    const cleanRoom = (
      this.session.joined ? this.session.roomId : offerRoomId || this.session.roomId
    )
      .trim()
      .toUpperCase();
    if (!cleanRoom) {
      return 'Enter the 6-character Table Code before pairing.';
    }

    // Protect a healthy live WebRTC connection from being torn down by a malformed Offer or Answer QR
    if (this.peer?.isOpen) {
      try {
        const desc = decompressSdp(offerToken);
        if (desc.type !== 'offer') {
          return 'That pairing QR is an Answer QR, not a Host Offer QR.';
        }
      } catch (err) {
        return err instanceof Error ? err.message : 'Invalid Host Offer QR.';
      }
    }

    if (!this.session.joined && offerRoomId) {
      const clearSnap =
        this.session.snapshot && this.session.snapshot.roomId.toUpperCase() !== offerRoomId;
      if (this.session.roomId !== offerRoomId || clearSnap) {
        this.session = {
          ...this.session,
          roomId: offerRoomId,
          ...(clearSnap ? { snapshot: null } : {}),
        };
        savePlayerSession(this.session, this.deps.storage);
      }
    }

    const cleanSeats = this.session.seats.map((s, i) => ({
      id: s.id,
      name: s.name.trim() || `Player ${i + 1}`,
      color: s.color,
    }));
    if (cleanSeats.length === 0) return 'Add at least 1 seat first.';

    let peer: PeerLike;
    try {
      peer = this.deps.peers.create({
        onStatus: (status) => {
          if (this.joinGuard.isDisposed() || this.peer !== peer) return;
          this.rtcStatus = status;

          if (status === 'open') {
            this.answerQrToken = null;
            this.pendingJoinAnswerToken = null;
            if (!this.hasSentJoinOnPeer) {
              this.hasSentJoinOnPeer = true;
              this.session = {
                ...this.session,
                roomId: cleanRoom,
                transport: 'webrtc',
                joined: true,
                seats: this.session.joined ? this.session.seats : cleanSeats,
              };
              const joinRpc = this.buildJoinRpc(
                'webrtc',
                this.pendingJoinProfileUpdate ? { profileUpdate: true } : undefined,
              );
              this.prevRoundKey = this.computeRoundKey(this.session);
              const sent = peer.send(joinRpc);
              savePlayerSession(this.session, this.deps.storage);
              this.flash(
                sent ? 'success' : 'warn',
                sent
                  ? 'Connected over Live Wi-Fi!'
                  : 'Connected, but failed to send join — scan an Offline QR backup.',
              );
            } else {
              this.flash('success', 'Live Wi-Fi reconnected!');
            }
          } else if (status === 'failed' || status === 'disconnected' || status === 'closed') {
            this.flash('warn', 'Live Wi-Fi dropped — you can still send any pick via Offline QR.');
          }
          this.emit();
        },
        onMessage: (msg) => {
          if (this.joinGuard.isDisposed() || this.peer !== peer) return;
          if (isHostSnapshot(msg)) {
            this.applySnapshot(msg);
          }
        },
        onWarning: () => {
          if (this.joinGuard.isDisposed() || this.peer !== peer) return;
          this.flash('warn', 'Ignored malformed message over WebRTC.');
        },
        onError: () => {
          if (this.joinGuard.isDisposed() || this.peer !== peer) return;
          this.flash('warn', 'WebRTC connection error — you can send picks via QR code.');
        },
      });
    } catch (err) {
      return err instanceof Error ? err.message : 'Failed to initialize WebRTC peer.';
    }

    const previousPeer = this.peer;
    this.peer = peer;
    this.hasSentJoinOnPeer = false;

    try {
      const answerToken = await peer.acceptOfferAndCreateAnswer(offerToken);
      if (this.joinGuard.isDisposed() || this.peer !== peer) {
        peer.close();
        return null;
      }
      previousPeer?.close();
      this.pendingOffer = null;
      this.pendingJoinAnswerToken = null;
      this.answerQrToken = answerToken;
      this.emit();
      return null;
    } catch (err) {
      if (this.peer === peer) {
        this.peer = previousPeer;
        if (!previousPeer) this.rtcStatus = 'idle';
      }
      peer.close();
      return err instanceof Error ? err.message : 'Invalid Host Offer QR.';
    }
  }

  clearAnswerQr(): void {
    this.answerQrToken = null;
    this.emit();
  }

  switchTransport(kind: RemoteTransportKind): void {
    if (kind === 'qr') {
      this.clearConnectTimer();
      this.pendingJoinAnswerToken = null;
      if (this.peer) {
        this.peer.close();
        this.peer = null;
        this.hasSentJoinOnPeer = false;
        this.rtcStatus = 'idle';
      }
    }
    this.updateSession({ ...this.session, transport: kind });
    if (kind === 'qr') {
      this.flash('success', 'Switched to Offline QR mode.');
    }
  }

  // ---------------------------------------------------------------------------
  // Round Input & Batched Submission
  // ---------------------------------------------------------------------------

  private dispatchRpc(rpc: ClientRpc, title: string, subtitle: string): QrPayload | null {
    const payload: QrPayload = { title, subtitle, value: encodeRpcQr(rpc) };
    this.lastBatchQr = payload;

    if (this.session.transport === 'webrtc' && this.peer?.isOpen) {
      const sent = this.peer.send(rpc);
      if (sent) {
        this.flash('success', 'Sent via Live Wi-Fi!');
        this.emit();
        return null;
      }
    }

    this.emit();
    return payload;
  }

  recordEstimate(entry: EstimateEntry, autoSubmitIfComplete = true): QrPayload | null {
    this.draftEstimates = { ...this.draftEstimates, [entry.playerId]: entry };
    this.emit();
    if (autoSubmitIfComplete) {
      const seats = this.cachedSnapshot.ownedSeats;
      if (seats.length > 0 && seats.every((s) => Boolean(this.draftEstimates[s.id]))) {
        return this.submitEstimatesBatch();
      }
    }
    return null;
  }

  submitEstimatesBatch(): QrPayload | null {
    const view = this.cachedSnapshot;
    const entries = view.ownedSeats
      .map((s) => this.draftEstimates[s.id])
      .filter((e): e is EstimateEntry => Boolean(e));
    if (entries.length === 0 || entries.length !== view.ownedSeats.length) return null;

    const rpc: ClientRpc = {
      v: 1,
      roomId: this.session.roomId,
      deviceId: this.session.deviceId,
      gameNumber: this.session.snapshot?.gameNumber ?? 1,
      round: view.activeRound,
      seq: this.nextSeq(),
      authToken: this.session.authToken,
      type: 'SUBMIT_ESTIMATES',
      entries,
    };
    this.hasSubmittedRoundRpc = true;
    return this.dispatchRpc(
      rpc,
      entries.length > 1 ? `Batched Estimates (${entries.length} seats)` : 'Estimate QR',
      'Show this obfuscated QR to the Host phone (prevents casual camera peeks).',
    );
  }

  recordBet(entry: BetEntry, autoSubmitIfComplete = true): QrPayload | null {
    this.draftBets = { ...this.draftBets, [entry.playerId]: entry };
    this.emit();
    if (autoSubmitIfComplete) {
      const seats = this.cachedSnapshot.ownedSeats;
      if (seats.length > 0 && seats.every((s) => Boolean(this.draftBets[s.id]))) {
        return this.submitBetsBatch();
      }
    }
    return null;
  }

  submitBetsBatch(): QrPayload | null {
    const view = this.cachedSnapshot;
    const entries = view.ownedSeats
      .map((s) => this.draftBets[s.id])
      .filter((e): e is BetEntry => Boolean(e));
    if (entries.length === 0 || entries.length !== view.ownedSeats.length) return null;

    const byPlayerId: Record<string, number> = {};
    for (const entry of entries) byPlayerId[entry.playerId] = entry.token;
    this.session = {
      ...this.session,
      pendingBetTokens: { round: view.activeRound, byPlayerId },
    };
    savePlayerSession(this.session, this.deps.storage);

    const rpc: ClientRpc = {
      v: 1,
      roomId: this.session.roomId,
      deviceId: this.session.deviceId,
      gameNumber: this.session.snapshot?.gameNumber ?? 1,
      round: view.activeRound,
      seq: this.nextSeq(),
      authToken: this.session.authToken,
      type: 'SUBMIT_BETS',
      entries,
    };
    this.hasSubmittedRoundRpc = true;
    return this.dispatchRpc(
      rpc,
      entries.length > 1 ? `Batched Bets (${entries.length} seats)` : 'Bet QR',
      'Show this obfuscated QR to the Host phone (hides picks from casual peeks).',
    );
  }

  /** React StrictMode-safe activation (re-arms after simulated unmount). */
  activate(): void {
    this.joinGuard.activate();
  }

  /** React unmount cleanup: closes live socket while keeping subscribers intact for StrictMode remount. */
  deactivate(): void {
    this.joinGuard.deactivate();
    this.clearConnectTimer();
    this.peer?.close(false, 'player_deactivated');
    this.peer = null;
    this.pendingJoinAnswerToken = null;
    this.hasSentJoinOnPeer = false;
    this.rtcStatus = 'idle';
  }

  leaveAndClear(): void {
    this.lastProfileQr = null;
    this.pendingProfileTargets = null;
    this.pendingJoinAnswerToken = null;
    this.pendingJoinProfileUpdate = false;
    this.dispose();
    clearPlayerSession(this.deps.storage);
  }

  dispose(): void {
    this.deactivate();
    this.listeners.clear();
  }
}
