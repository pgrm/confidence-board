import { generateAuthToken, randomId } from '../engine/reducer';
import {
  DEFAULT_TOKEN_VALUES,
  MAX_SEATS_PER_DEVICE,
  PLAYER_COLORS,
  type BetEntry,
  type ClientRpc,
  type EstimateEntry,
  type HostSnapshot,
  type Phase,
  type RemoteTransportKind,
  type RoundMode,
  type SnapshotPlayer,
} from '../engine/types';
import { decodeRpcQr, encodeRpcQr, isHostSnapshot } from '../protocol/qrCodec';
import {
  clearPlayerSession,
  savePlayerSession,
  type PlayerSeatDraft,
  type PlayerSession,
} from '../protocol/storage';
import type { PeerConnectionStatus } from '../protocol/transport';
import {
  defaultSessionDeps,
  type Banner,
  type PeerLike,
  type QrPayload,
  type SessionDeps,
} from './deps';

export interface OwnedSeatView extends SnapshotPlayer {
  pendingToken?: number;
}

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
  lastBatchQr: QrPayload | null;
  draftEstimates: Record<string, EstimateEntry>;
  draftBets: Record<string, BetEntry>;
  banner: Banner | null;
}

export function createDefaultPlayerSession(
  idGen: (prefix: string, len?: number) => string = randomId,
): PlayerSession {
  return {
    v: 1,
    deviceId: idGen('d', 6),
    authToken: idGen('t', 24),
    deviceLabel: 'Player Phone',
    roomId: '',
    transport: 'qr',
    joined: false,
    seq: 1,
    seats: [{ id: idGen('p', 6), name: '', color: PLAYER_COLORS[1] }],
    snapshot: null,
    localUsedTokens: {},
    manualOverrideActive: false,
    manualRound: 1,
    manualMode: 'true_false',
    manualPhase: 'bet',
  };
}

function flushPendingTokensIntoUsed(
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

  private session: PlayerSession;
  private peer: PeerLike | null = null;
  private hasSentJoinOnPeer = false;
  private rtcStatus: PeerConnectionStatus = 'idle';
  private answerQrToken: string | null = null;
  private lastBatchQr: QrPayload | null = null;
  private lastJoinQr: QrPayload | null = null;
  private draftEstimates: Record<string, EstimateEntry> = {};
  private draftBets: Record<string, BetEntry> = {};
  private prevRoundKey: string;
  private banner: Banner | null = null;
  private disposed = false;
  private cachedSnapshot: PlayerViewSnapshot;

  constructor(initialSession: PlayerSession, deps: Partial<SessionDeps> = {}) {
    this.deps = { ...defaultSessionDeps, ...deps };
    this.session = {
      ...initialSession,
      authToken: initialSession.authToken ?? generateAuthToken(),
    };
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

  private computeDerived(s: PlayerSession) {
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

  private computeRoundKey(s: PlayerSession): string {
    return this.computeDerived(s).currentRoundKey;
  }

  private buildViewSnapshot(): PlayerViewSnapshot {
    const s = this.session;
    const { activeRound, activeMode, activePhase, currentRoundKey } = this.computeDerived(s);
    const snap = s.snapshot;
    const tokenValues = snap?.config.tokenValues ?? DEFAULT_TOKEN_VALUES;

    const pendingMap =
      s.pendingBetTokens && s.pendingBetTokens.round === activeRound
        ? s.pendingBetTokens.byPlayerId
        : {};

    let ownedSeats: OwnedSeatView[];
    let takenOverAll = false;

    if (snap && s.joined && snap.phase !== 'lobby') {
      const remoteOwned = snap.players.filter((p) => p.deviceId === s.deviceId);
      if (remoteOwned.length === 0) {
        ownedSeats = [];
        takenOverAll = true;
      } else {
        ownedSeats = remoteOwned.map((p) => ({
          ...p,
          // Merge local committed usedTokens if player ran manual rounds ahead of snapshot
          usedTokens: Array.from(
            new Set([...p.usedTokens, ...(s.localUsedTokens[p.id] ?? [])]),
          ),
          pendingToken: pendingMap[p.id],
        }));
      }
    } else {
      ownedSeats = s.seats.map((seat) => ({
        id: seat.id,
        name: seat.name.trim() || 'Player',
        color: seat.color,
        deviceId: s.deviceId,
        usedTokens: s.localUsedTokens[seat.id] ?? [],
        score: 0,
        pendingToken: pendingMap[seat.id],
      }));
    }

    const isRtcOpen = s.transport === 'webrtc' && this.rtcStatus === 'open';
    const needsReconnect = s.joined && s.transport === 'webrtc' && !isRtcOpen;
    const showDroppedBanner =
      s.joined &&
      s.transport === 'webrtc' &&
      this.rtcStatus !== 'open' &&
      this.rtcStatus !== 'idle';

    // Prefer join QR if player is still in lobby/pre-round-1 before any round RPC
    const effectiveLastQr = this.lastBatchQr ?? this.lastJoinQr;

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
      lastBatchQr: effectiveLastQr,
      draftEstimates: this.draftEstimates,
      draftBets: this.draftBets,
      banner: this.banner,
    };
  }

  private emit(): void {
    if (this.disposed) return;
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

  private flash(kind: Banner['kind'], text: string): void {
    this.banner = { kind, text };
    this.emit();
  }

  dismissBanner(): void {
    if (!this.banner) return;
    this.banner = null;
    this.emit();
  }

  // ---------------------------------------------------------------------------
  // Pre-join Seat Setup & Offline Manual Controls
  // ---------------------------------------------------------------------------

  setRoomId(roomId: string): void {
    this.updateSession({
      ...this.session,
      roomId: roomId.toUpperCase().slice(0, 6),
    });
  }

  addSeatDraft(): void {
    if (this.session.joined || this.session.seats.length >= MAX_SEATS_PER_DEVICE) return;
    const nextColor = PLAYER_COLORS[(this.session.seats.length + 1) % PLAYER_COLORS.length]!;
    this.updateSession({
      ...this.session,
      seats: [
        ...this.session.seats,
        { id: this.deps.ids.nextId('p', 6), name: '', color: nextColor },
      ],
    });
  }

  updateSeatDraft(idx: number, patch: Partial<PlayerSeatDraft>): void {
    if (this.session.joined) return;
    if (idx < 0 || idx >= this.session.seats.length) return;
    const next = [...this.session.seats];
    next[idx] = { ...next[idx]!, ...patch };
    this.updateSession({ ...this.session, seats: next });
  }

  removeSeatDraft(idx: number): void {
    if (this.session.joined || this.session.seats.length <= 1) return;
    this.updateSession({
      ...this.session,
      seats: this.session.seats.filter((_, i) => i !== idx),
    });
  }

  setManualConfig(
    patch: Partial<Pick<PlayerSession, 'manualRound' | 'manualMode' | 'manualPhase'>>,
  ): void {
    let nextUsed = this.session.localUsedTokens;
    let nextPending = this.session.pendingBetTokens;
    let nextRound = patch.manualRound !== undefined ? Math.max(1, patch.manualRound) : this.session.manualRound;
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
      manualRound: this.cachedSnapshot.activeRound + 1,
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
    const prev = this.session;

    if (prev.joined && prev.roomId && incoming.roomId.toUpperCase() !== prev.roomId.toUpperCase()) {
      return `Room mismatch: this QR is for ${incoming.roomId}, not ${prev.roomId}.`;
    }
    if (prev.snapshot && incoming.roomId === prev.snapshot.roomId && incoming.rev < prev.snapshot.rev) {
      return `Ignored older sync QR (rev ${incoming.rev} < current rev ${prev.snapshot.rev}).`;
    }

    const nextUsed = { ...prev.localUsedTokens };
    for (const p of incoming.players) {
      if (p.deviceId === prev.deviceId) {
        nextUsed[p.id] = [...p.usedTokens];
      }
    }

    const shouldClearPending =
      prev.pendingBetTokens &&
      (incoming.round > prev.pendingBetTokens.round ||
        (incoming.round === prev.pendingBetTokens.round && incoming.phase === 'reveal'));

    this.lastJoinQr = null;
    this.updateSession({
      ...prev,
      roomId: incoming.roomId.toUpperCase(),
      snapshot: incoming,
      localUsedTokens: nextUsed,
      pendingBetTokens: shouldClearPending ? undefined : prev.pendingBetTokens,
      manualOverrideActive: false,
      manualRound: incoming.round > 0 ? incoming.round : prev.manualRound,
      manualMode: incoming.mode ?? prev.manualMode,
      manualPhase: incoming.phase === 'estimate' ? 'estimate' : 'bet',
    });

    this.flash(
      'success',
      `Synced! Round ${incoming.round || 'Lobby'} · ${incoming.phase.replace('_', ' ')}`,
    );
    return null;
  }

  // ---------------------------------------------------------------------------
  // Transport & Pairing
  // ---------------------------------------------------------------------------

  private buildJoinRpc(transport: RemoteTransportKind): ClientRpc {
    const cleanSeats = this.session.seats.map((s, i) => ({
      id: s.id,
      name: s.name.trim() || `Player ${i + 1}`,
      color: s.color,
    }));
    const label =
      cleanSeats.length > 1
        ? `${cleanSeats.map((s) => s.name).join(' + ')} Phone`.slice(0, 64)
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
    };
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

    const nextSession: PlayerSession = {
      ...this.session,
      roomId: cleanRoom,
      transport: 'qr',
      joined: true,
      seats: cleanSeats,
    };
    this.session = nextSession;
    const rpc = this.buildJoinRpc('qr');
    const qrPayload: QrPayload = {
      title: 'Join Table QR',
      subtitle: `Show this QR to the Host phone to register ${cleanSeats.map((s) => s.name).join(', ')}.`,
      value: encodeRpcQr(rpc),
    };
    this.lastJoinQr = qrPayload;
    this.updateSession(this.session);
    return qrPayload;
  }

  async acceptOfferQr(raw: string): Promise<string | null> {
    if (!this.deps.peers.isSupported()) {
      return 'WebRTC is unavailable in this browser. Use QR-RPC instead.';
    }
    const cleanRoom = this.session.roomId.trim().toUpperCase();
    if (!cleanRoom) {
      return 'Enter the 6-character Room Code before pairing.';
    }

    const cleanSeats = this.session.seats.map((s, i) => ({
      id: s.id,
      name: s.name.trim() || `Player ${i + 1}`,
      color: s.color,
    }));
    if (cleanSeats.length === 0) return 'Add at least 1 seat first.';

    this.peer?.close();
    this.hasSentJoinOnPeer = false;

    const peer = this.deps.peers.create({
      onStatus: (status) => {
        if (this.disposed || this.peer !== peer) return;
        this.rtcStatus = status;

        if (status === 'open') {
          this.answerQrToken = null;
          if (!this.hasSentJoinOnPeer) {
            this.hasSentJoinOnPeer = true;
            // Persist roomId & seats right before sending JOIN_DEVICE
            this.session = {
              ...this.session,
              roomId: cleanRoom,
              transport: 'webrtc',
              joined: true,
              seats: this.session.joined ? this.session.seats : cleanSeats,
            };
            const joinRpc = this.buildJoinRpc('webrtc');
            const sent = peer.send(joinRpc);
            savePlayerSession(this.session, this.deps.storage);
            this.flash(
              sent ? 'success' : 'warn',
              sent
                ? 'Connected over Local Wi-Fi!'
                : 'Connected, but failed to send join — scan a QR backup.',
            );
          } else {
            this.flash('success', 'Local Wi-Fi reconnected!');
          }
        } else if (status === 'failed' || status === 'disconnected') {
          this.flash('warn', 'Local Wi-Fi dropped — you can still send any pick via QR code.');
        }
        this.emit();
      },
      onMessage: (msg) => {
        if (this.disposed || this.peer !== peer) return;
        if (isHostSnapshot(msg)) {
          this.applySnapshot(msg);
        }
      },
    });
    this.peer = peer;

    try {
      const answerToken = await peer.acceptOfferAndCreateAnswer(raw.trim());
      if (this.disposed || this.peer !== peer) {
        peer.close();
        return null;
      }
      this.answerQrToken = answerToken;
      this.emit();
      return null;
    } catch (err) {
      if (this.peer === peer) {
        this.peer = null;
        this.rtcStatus = 'idle';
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
    if (kind === 'qr' && this.peer) {
      this.peer.close();
      this.peer = null;
      this.hasSentJoinOnPeer = false;
      this.rtcStatus = 'idle';
    }
    this.updateSession({ ...this.session, transport: kind });
    if (kind === 'qr') {
      this.flash('success', 'Switched to QR-RPC backup mode.');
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
        this.flash('success', 'Sent via Local Wi-Fi!');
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
      round: view.activeRound,
      seq: this.nextSeq(),
      authToken: this.session.authToken,
      type: 'SUBMIT_ESTIMATES',
      entries,
    };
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
      round: view.activeRound,
      seq: this.nextSeq(),
      authToken: this.session.authToken,
      type: 'SUBMIT_BETS',
      entries,
    };
    return this.dispatchRpc(
      rpc,
      entries.length > 1 ? `Batched Bets (${entries.length} seats)` : 'Bet QR',
      'Show this obfuscated QR to the Host phone (hides picks from casual peeks).',
    );
  }

  leaveAndClear(): void {
    this.dispose();
    clearPlayerSession(this.deps.storage);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.peer?.close();
    this.peer = null;
    this.listeners.clear();
  }
}
