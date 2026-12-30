import {
  addHostLocalPlayer,
  applyClientRpc,
  buildHostSnapshot,
  commitRoundAndAdvance,
  getReaderPlayerId,
  removeHostLocalPlayer,
  resetRemoteConnections,
  revealEstimates,
  revealRound,
  selectRoundMode,
  setDeviceConnected,
  setDeviceTransport,
  startGame,
  startNumberLineBetting,
  submitHostLocalBets,
  submitHostLocalEstimates,
  takeOverPlayerOnHost,
  toggleFriendshipOverride,
  updateRoomConfig,
} from '../engine/reducer';
import { parseSmartNumber } from '../engine/numberParser';
import {
  PLAYER_COLORS,
  hasOwn,
  type BetEntry,
  type ClientRpc,
  type EstimateEntry,
  type Player,
  type RemoteTransportKind,
  type RoomState,
  type RoundMode,
} from '../engine/types';
import { decodeRpcQr, encodeRpcQr, isClientRpc } from '../protocol/qrCodec';
import { buildOfferQrLink, buildSyncQrLink } from '../protocol/qrLink';
import { clearHostState, saveHostState } from '../protocol/storage';
import {
  defaultSessionDeps,
  type Banner,
  type PeerLike,
  type SessionDeps,
} from './deps';

export interface HostViewSnapshot {
  state: RoomState;
  banner: Banner | null;
  pendingPairing: { offerToken: string; offerQrValue: string; slotId: string } | null;
  pairingStep: 'idle' | 'show_offer' | 'scan_answer' | 'connecting';
  hostLocalPlayers: Player[];
  readerPlayer: Player | null;
  lockedCount: number;
  allPlayersLocked: boolean;
  sortedStandings: Player[];
}

interface PendingSlot {
  slotId: string;
  peer: PeerLike;
  boundDeviceId: string | null;
  offerToken: string;
  step: 'show_offer' | 'scan_answer' | 'connecting';
  timeoutId?: ReturnType<typeof setTimeout>;
}

const UNBOUND_HANDSHAKE_TIMEOUT_MS = 25000;

/**
 * Deep module owning all Host session state synchronously:
 * - RoomState (eliminates React stale-ref lost-update races)
 * - rev-gated snapshot broadcasts & localStorage persistence
 * - WebRTC peer lifecycle (separate pending map, closes superseded peers, surfaces pre-join ICE failures)
 * - Per-peer deviceId binding (blocks cross-device spoofing over WebRTC)
 * - E1:/W1: QR encoding/decoding
 */
export class HostController {
  private readonly deps: SessionDeps;
  private readonly listeners = new Set<() => void>();
  private readonly activePeers = new Map<string, PeerLike>();
  private readonly pendingSlots = new Map<string, PendingSlot>();

  private state: RoomState;
  private lastBroadcastRev: number;
  private lastSavedState: RoomState | null = null;
  private banner: Banner | null = null;
  private activePairingSlotId: string | null = null;
  private disposed = false;
  private cachedSnapshot: HostViewSnapshot;

  constructor(initialState: RoomState, deps: Partial<SessionDeps> = {}) {
    this.deps = { ...defaultSessionDeps, ...deps };
    // On resume after reload, no live WebRTC sockets exist yet — mark remote Wi-Fi peers disconnected
    this.state = resetRemoteConnections(initialState);
    this.lastBroadcastRev = this.state.rev;
    this.persistIfNeeded();
    this.cachedSnapshot = this.buildViewSnapshot();
  }

  // ---------------------------------------------------------------------------
  // Subscription (compatible with React useSyncExternalStore)
  // ---------------------------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getViewSnapshot = (): HostViewSnapshot => this.cachedSnapshot;

  private buildViewSnapshot(): HostViewSnapshot {
    const s = this.state;
    const hostLocalPlayers = s.players.filter((p) => p.deviceId === s.hostDeviceId);
    const readerId = getReaderPlayerId(s);
    const readerPlayer = readerId ? s.players.find((p) => p.id === readerId) ?? null : null;
    const lockedCount =
      s.phase === 'estimate'
        ? s.players.filter((p) => hasOwn(s.activeRound.estimates, p.id)).length
        : s.phase === 'bet'
          ? s.players.filter((p) => hasOwn(s.activeRound.bets, p.id)).length
          : 0;
    const allPlayersLocked = s.players.length > 0 && lockedCount === s.players.length;
    const sortedStandings = [...s.players].sort((a, b) => b.score - a.score);

    const activePending = this.activePairingSlotId
      ? this.pendingSlots.get(this.activePairingSlotId) ?? null
      : null;

    return {
      state: s,
      banner: this.banner,
      pendingPairing: activePending
        ? {
            offerToken: activePending.offerToken,
            offerQrValue: activePending.offerToken
              ? buildOfferQrLink(s.roomId, activePending.offerToken, this.deps.getBaseUrl())
              : '',
            slotId: activePending.slotId,
          }
        : null,
      pairingStep: activePending ? activePending.step : 'idle',
      hostLocalPlayers,
      readerPlayer,
      lockedCount,
      allPlayersLocked,
      sortedStandings,
    };
  }

  private emit(): void {
    if (this.disposed) return;
    this.cachedSnapshot = this.buildViewSnapshot();
    for (const listener of this.listeners) listener();
  }

  private persistIfNeeded(): void {
    if (this.state === this.lastSavedState) return;
    this.lastSavedState = this.state;
    saveHostState(this.state, this.deps.storage);
  }

  private setState(next: RoomState): void {
    if (next === this.state) return;
    const revIncreased = next.rev > this.lastBroadcastRev;
    this.state = next;
    this.persistIfNeeded();
    if (revIncreased) {
      this.lastBroadcastRev = next.rev;
      this.broadcastSnapshot();
    }
    this.emit();
  }

  private broadcastSnapshot(): void {
    const snap = buildHostSnapshot(this.state);
    for (const peer of this.activePeers.values()) {
      if (peer.isOpen) {
        peer.send(snap);
      }
    }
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
  // Game & Room Commands
  // ---------------------------------------------------------------------------

  addLocalPlayer(name: string, color?: string): boolean {
    if (this.state.displayOnly) return false;
    const nextColor = color ?? PLAYER_COLORS[this.state.players.length % PLAYER_COLORS.length]!;
    const next = addHostLocalPlayer(this.state, name, nextColor, this.deps.ids.nextId);
    if (next === this.state) return false;
    this.setState(next);
    return true;
  }

  removeLocalPlayer(playerId: string): void {
    if (this.state.displayOnly) return;
    this.setState(removeHostLocalPlayer(this.state, playerId));
  }

  takeOverPlayer(playerId: string): void {
    if (this.state.displayOnly) return;
    const player = this.state.players.find((p) => p.id === playerId);
    const next = takeOverPlayerOnHost(this.state, playerId);
    if (next === this.state) return;
    this.setState(next);
    if (player) {
      this.flash('success', `Took over ${player.name} on Host phone (score & tokens kept).`);
    }
  }

  setDeviceTransport(deviceId: string, transport: RemoteTransportKind): void {
    if (transport === 'qr') {
      // Close active WebRTC peer so stale socket doesn't keep receiving snapshots or flip status
      const existing = this.activePeers.get(deviceId);
      if (existing) {
        this.activePeers.delete(deviceId);
        existing.close();
      }
    }
    const connectedOverride =
      transport === 'webrtc' ? (this.activePeers.get(deviceId)?.isOpen ?? false) : undefined;
    const next = setDeviceTransport(
      this.state,
      deviceId,
      transport,
      connectedOverride,
      this.deps.clock.now(),
    );
    if (next === this.state) return;
    this.setState(next);
    this.flash(
      'success',
      transport === 'qr'
        ? 'Switched device to QR-RPC mode.'
        : 'Switched device to Local Wi-Fi (re-pair via QR if offline).',
    );
  }

  updateTokensFromText(csv: string): boolean {
    if (this.state.phase !== 'lobby') {
      this.flash('error', 'Token settings can only be changed in the lobby.');
      return false;
    }
    const parsed = Array.from(
      new Set(
        csv
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n > 0 && n <= 1e12),
      ),
    ).sort((a, b) => a - b);

    if (parsed.length === 0) {
      this.flash('error', 'Enter comma-separated positive numbers (e.g. 1,2,3,4,5,6,7,8,9,10).');
      return false;
    }
    const next = updateRoomConfig(this.state, {
      tokenValues: parsed,
      totalRounds: parsed.length,
    });
    if (next === this.state) return false;
    this.setState(next);
    this.flash('success', `Updated token set (${next.config.tokenValues.length} unique tokens).`);
    return true;
  }

  startGame(): void {
    const next = startGame(this.state);
    if (next === this.state) return;
    this.setState(next);
    this.flash('success', 'Round 1 started — remote device seats are now locked.');
  }

  selectMode(mode: RoundMode): void {
    this.setState(selectRoundMode(this.state, mode));
  }

  submitLocalEstimates(entries: EstimateEntry[]): void {
    const next = submitHostLocalEstimates(this.state, entries);
    if (next === this.state) return;
    this.setState(next);
    if (entries.length === 1) {
      const p = this.state.players.find((x) => x.id === entries[0]!.playerId);
      if (p) this.flash('success', `${p.name}'s estimate locked in!`);
    }
  }

  submitLocalBets(entries: BetEntry[]): void {
    const next = submitHostLocalBets(this.state, entries);
    if (next === this.state) return;
    this.setState(next);
    if (entries.length === 1) {
      const p = this.state.players.find((x) => x.id === entries[0]!.playerId);
      if (p) this.flash('success', `${p.name}'s bet locked in (hidden).`);
    }
  }

  revealEstimates(): void {
    this.setState(revealEstimates(this.state));
  }

  startNumberLineBetting(): void {
    this.setState(startNumberLineBetting(this.state));
  }

  /**
   * Reveals & auto-scores the current round.
   * Guards against accidentally burning a round with 0 bets unless `allowEmpty: true`.
   */
  revealWithAnswer(input: { answer?: string; rawNumber?: string; allowEmpty?: boolean }): boolean {
    const betCount = Object.keys(this.state.activeRound.bets).length;
    if (betCount === 0 && !input.allowEmpty) {
      this.flash('error', 'No bets locked in yet — wait for players or confirm empty reveal.');
      return false;
    }

    if (this.state.activeRound.mode === 'number_line') {
      const parsed = parseSmartNumber(input.rawNumber ?? '');
      if (!parsed) {
        this.flash('error', 'Enter the true numeric answer from the card.');
        return false;
      }
      const next = revealRound(this.state, parsed.display, parsed.value);
      if (next === this.state) return false;
      this.setState(next);
      return true;
    }

    const ans = (input.answer ?? '').trim();
    if (!ans) {
      this.flash('error', 'Select the correct answer from the card.');
      return false;
    }
    const next = revealRound(this.state, ans);
    if (next === this.state) {
      this.flash('error', `Invalid answer "${ans}" for the current round mode.`);
      return false;
    }
    this.setState(next);
    return true;
  }

  toggleOverride(playerId: string): void {
    this.setState(toggleFriendshipOverride(this.state, playerId));
  }

  commitRound(): void {
    this.setState(commitRoundAndAdvance(this.state));
  }

  // ---------------------------------------------------------------------------
  // Incoming RPC Processing (Shared by WebRTC DataChannels & QR-RPC)
  // ---------------------------------------------------------------------------

  private applyIncomingRpc(rpc: ClientRpc, pendingSlot?: PendingSlot): string | null {
    // Enforce WebRTC channel -> deviceId binding to block spoofing across peers
    if (pendingSlot && pendingSlot.boundDeviceId !== null) {
      if (rpc.type === 'JOIN_DEVICE' || rpc.deviceId !== pendingSlot.boundDeviceId) {
        return 'Rejected spoofed or duplicate join on an already-bound WebRTC channel.';
      }
    }

    const res = applyClientRpc(this.state, rpc, this.deps.clock.now(), this.deps.ids.nextId);
    if (!res.accepted) {
      this.flash('error', res.error ?? 'Rejected RPC.');
      return res.error ?? 'Rejected RPC.';
    }

    // Bind and promote pending WebRTC peer ONLY after JOIN_DEVICE succeeds
    let promoted = false;
    if (pendingSlot && rpc.type === 'JOIN_DEVICE') {
      const previous = this.activePeers.get(rpc.deviceId);
      if (res.duplicate && previous && previous.isOpen && previous !== pendingSlot.peer) {
        return 'Rejected duplicate join while an active connection exists for this device.';
      }
      pendingSlot.boundDeviceId = rpc.deviceId;
      this.pendingSlots.delete(pendingSlot.slotId);
      if (this.activePairingSlotId === pendingSlot.slotId) {
        this.activePairingSlotId = null;
      }
      if (previous && previous !== pendingSlot.peer) {
        previous.close();
      }
      this.activePeers.set(rpc.deviceId, pendingSlot.peer);
      promoted = true;
    }

    const prevRev = this.state.rev;
    this.state = res.state;
    this.persistIfNeeded();
    if (this.state.rev > prevRev) {
      this.lastBroadcastRev = this.state.rev;
      this.broadcastSnapshot();
    } else if (promoted && pendingSlot?.peer.isOpen) {
      // Ensure a reconnecting peer receives the latest snapshot even when rev didn't bump
      pendingSlot.peer.send(buildHostSnapshot(this.state));
    }

    if (res.duplicate) {
      this.flash(
        'warn',
        `Already received this ${rpc.type === 'SUBMIT_BETS' ? 'bet' : 'update'} (duplicate ignored).`,
      );
    } else if (rpc.type === 'JOIN_DEVICE') {
      const names = rpc.players.map((p) => p.name).join(', ');
      const verb = this.state.phase === 'lobby' ? 'joined' : 'reconnected';
      this.flash('success', `${names} ${verb} via ${rpc.transport === 'webrtc' ? 'Local Wi-Fi' : 'QR-RPC'}!`);
    } else if (rpc.type === 'SUBMIT_ESTIMATES') {
      this.flash('success', `Received ${rpc.entries.length} estimate${rpc.entries.length === 1 ? '' : 's'}!`);
    } else if (rpc.type === 'SUBMIT_BETS') {
      this.flash('success', `Locked in ${rpc.entries.length} bet${rpc.entries.length === 1 ? '' : 's'} (hidden until Reveal).`);
    }
    this.emit();
    return null;
  }

  ingestClientQr(raw: string): string | null {
    try {
      const decoded = decodeRpcQr(raw);
      if (!isClientRpc(decoded)) {
        return 'That is a Host Sync QR, not a Player RPC QR.';
      }
      return this.applyIncomingRpc(decoded);
    } catch (err) {
      return err instanceof Error ? err.message : 'Could not decode QR code.';
    }
  }

  encodeSyncQr(): string {
    return buildSyncQrLink(encodeRpcQr(buildHostSnapshot(this.state)), this.deps.getBaseUrl());
  }

  // ---------------------------------------------------------------------------
  // WebRTC Pairing Lifecycle
  // ---------------------------------------------------------------------------

  async startWebRtcPairing(): Promise<void> {
    if (!this.deps.peers.isSupported()) {
      this.flash('warn', 'WebRTC is unavailable in this browser. Use QR-RPC instead.');
      return;
    }

    // Close any previous abandoned pending offer before starting a new one
    if (this.activePairingSlotId) {
      this.cancelWebRtcPairing();
    }

    const slotId = this.deps.ids.nextId('pair', 6);
    const slot: PendingSlot = {
      slotId,
      peer: null as unknown as PeerLike,
      boundDeviceId: null,
      offerToken: '',
      step: 'show_offer',
    };

    let peer: PeerLike;
    try {
      peer = this.deps.peers.create({
        onStatus: (status) => {
          if (this.disposed) return;

          if (status === 'open') {
            if (slot.boundDeviceId) {
              if (this.activePeers.get(slot.boundDeviceId) === peer) {
                const next = setDeviceConnected(this.state, slot.boundDeviceId, true, this.deps.clock.now());
                this.setState(next);
                peer.send(buildHostSnapshot(this.state));
              }
            }
            return;
          }

          if (status === 'disconnected' || status === 'failed' || status === 'closed') {
            if (slot.boundDeviceId) {
              if (this.activePeers.get(slot.boundDeviceId) === peer) {
                const next = setDeviceConnected(this.state, slot.boundDeviceId, false, this.deps.clock.now());
                this.setState(next);
              }
            } else {
              this.cleanupPendingSlot(slotId);
              this.flash(
                'error',
                'Local Wi-Fi pairing failed (Wi-Fi isolation or game already started). Use hotspot, QR-RPC, or add a Host local seat.',
              );
            }
          }
        },
        onMessage: (msg) => {
          if (this.disposed) return;
          try {
            if (!isClientRpc(msg)) return;
            const activeBound = slot.boundDeviceId;
            if (activeBound) {
              if (msg.type === 'JOIN_DEVICE' || msg.deviceId !== activeBound) {
                this.flash('warn', 'Ignored unexpected message from paired WebRTC peer.');
                return;
              }
              this.applyIncomingRpc(msg);
            } else {
              const err = this.applyIncomingRpc(msg, slot);
              // Close rejected unbound peer immediately so Player sees disconnect instead of false "Connected"
              if (err && slot.boundDeviceId === null) {
                this.cleanupPendingSlot(slotId);
              }
            }
          } catch {
            this.flash('warn', 'Ignored malformed message over WebRTC.');
          }
        },
        onWarning: () => {
          if (this.disposed) return;
          this.flash('warn', 'Ignored malformed or oversized frame over WebRTC.');
        },
        onError: () => {
          if (this.disposed) return;
          if (!slot.boundDeviceId) {
            this.cleanupPendingSlot(slotId);
            this.flash('error', 'WebRTC pairing error. Use QR-RPC backup anytime.');
          } else {
            this.flash('warn', 'WebRTC connection hiccup. That player can send a QR backup anytime.');
          }
        },
      });
    } catch (err) {
      this.flash('error', err instanceof Error ? err.message : 'Failed to initialize WebRTC peer.');
      return;
    }

    slot.peer = peer;
    this.pendingSlots.set(slotId, slot);
    // Track slot immediately so cancelWebRtcPairing() works even during ICE gathering
    this.activePairingSlotId = slotId;

    try {
      const offerToken = await peer.createOfferToken();
      if (this.disposed || !this.pendingSlots.has(slotId)) {
        peer.close();
        return;
      }
      slot.offerToken = offerToken;
      slot.step = 'show_offer';
      this.emit();
    } catch (err) {
      this.cleanupPendingSlot(slotId);
      this.flash('error', err instanceof Error ? err.message : 'Failed to create WebRTC offer.');
    }
  }

  openAnswerScanner(): void {
    if (!this.activePairingSlotId) return;
    const slot = this.pendingSlots.get(this.activePairingSlotId);
    if (!slot) return;
    slot.step = 'scan_answer';
    this.emit();
  }

  backToOfferDisplay(): void {
    if (!this.activePairingSlotId) return;
    const slot = this.pendingSlots.get(this.activePairingSlotId);
    if (!slot) return;
    slot.step = 'show_offer';
    this.emit();
  }

  async acceptPairingAnswer(raw: string): Promise<string | null> {
    if (!this.activePairingSlotId) return 'No active pairing session.';
    const slot = this.pendingSlots.get(this.activePairingSlotId);
    if (!slot) return 'No active pairing session.';

    try {
      await slot.peer.acceptAnswerToken(raw.trim());
      if (this.disposed || !this.pendingSlots.has(slot.slotId)) {
        return null;
      }
      if (this.activePairingSlotId === slot.slotId) {
        this.activePairingSlotId = null;
      }
      if (!slot.boundDeviceId) {
        slot.step = 'connecting';
        if (slot.timeoutId) clearTimeout(slot.timeoutId);
        slot.timeoutId = setTimeout(() => {
          if (!this.disposed && this.pendingSlots.has(slot.slotId) && !slot.boundDeviceId) {
            this.cleanupPendingSlot(slot.slotId);
            this.flash(
              'error',
              'Local Wi-Fi handshake timed out. Switch to phone hotspot or use QR-RPC backup.',
            );
          }
        }, UNBOUND_HANDSHAKE_TIMEOUT_MS);
        this.flash('success', 'Pairing answer accepted — waiting for local Wi-Fi channel...');
      }
      this.emit();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid pairing answer QR.';
    }
  }

  cancelWebRtcPairing(): void {
    if (!this.activePairingSlotId) return;
    this.cleanupPendingSlot(this.activePairingSlotId);
    this.emit();
  }

  private cleanupPendingSlot(slotId: string): void {
    const slot = this.pendingSlots.get(slotId);
    if (slot) {
      if (slot.timeoutId) clearTimeout(slot.timeoutId);
      this.pendingSlots.delete(slotId);
      slot.peer.close();
    }
    if (this.activePairingSlotId === slotId) {
      this.activePairingSlotId = null;
    }
  }

  /** React StrictMode-safe activation (re-arms after simulated unmount). */
  activate(): void {
    this.disposed = false;
  }

  /** React unmount cleanup: closes live sockets while keeping subscribers intact for StrictMode remount. */
  deactivate(): void {
    this.disposed = true;
    for (const slot of this.pendingSlots.values()) {
      if (slot.timeoutId) clearTimeout(slot.timeoutId);
      slot.peer.close();
    }
    this.pendingSlots.clear();
    this.activePairingSlotId = null;
    for (const peer of this.activePeers.values()) peer.close();
    this.activePeers.clear();
  }

  resetAndClear(): void {
    this.dispose();
    clearHostState(this.deps.storage);
  }

  dispose(): void {
    this.deactivate();
    this.listeners.clear();
  }
}
