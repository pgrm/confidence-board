import {
  addHostLocalPlayer,
  applyClientRpc,
  buildHostSnapshot,
  commitRoundAndAdvance,
  getReaderPlayerId,
  removeHostLocalPlayer,
  removePlayerInLobby,
  resetRemoteConnections,
  returnToTableLobby,
  revealEstimates,
  revealRound,
  selectRoundMode,
  setDeviceConnected,
  setDeviceTransport,
  startGame,
  startNextGame,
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
import { classifyConnectionFailure, logDiag, recordDiagnosis } from '../protocol/diagnostics';
import {
  decodeCombinedReturnQr,
  decodeRpcQr,
  encodeRpcQr,
  isClientRpc,
} from '../protocol/qrCodec';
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
  lobbyJoinQr: {
    value: string;
    hasWebRtcOffer: boolean;
    ready: boolean;
    error: string | null;
  };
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
  /** True when the player was already registered via a C1: combined Return QR while waiting for Wi-Fi upgrade. */
  preRegisteredNames?: string;
  offerToken: string;
  step: 'show_offer' | 'scan_answer' | 'connecting';
  timeoutId?: ReturnType<typeof setTimeout>;
}

const UNBOUND_HANDSHAKE_TIMEOUT_MS = 12000;
export const MAX_PENDING_SLOTS = 16;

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
  private lobbyQrError: string | null = null;
  private lobbyQrPreparing = false;
  private lobbyQrPrepGen = 0;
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

    const offerQrValue = activePending?.offerToken
      ? buildOfferQrLink(s.roomId, activePending.offerToken, this.deps.getBaseUrl())
      : '';
    const fallbackSyncValue =
      s.phase === 'lobby'
        ? buildSyncQrLink(encodeRpcQr(buildHostSnapshot(s)), this.deps.getBaseUrl())
        : '';
    const lobbyJoinQr = activePending?.offerToken
      ? { value: offerQrValue, hasWebRtcOffer: true, ready: true, error: null }
      : this.lobbyQrPreparing
        ? { value: fallbackSyncValue, hasWebRtcOffer: false, ready: false, error: null }
        : {
            value: fallbackSyncValue,
            hasWebRtcOffer: false,
            ready: Boolean(fallbackSyncValue),
            error: this.lobbyQrError,
          };

    return {
      state: s,
      banner: this.banner,
      pendingPairing: activePending
        ? {
            offerToken: activePending.offerToken,
            offerQrValue,
            slotId: activePending.slotId,
          }
        : null,
      pairingStep: activePending ? activePending.step : 'idle',
      lobbyJoinQr,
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

  private flash(kind: Banner['kind'], text: string, showDiagnostics = false): void {
    this.banner = showDiagnostics ? { kind, text, showDiagnostics } : { kind, text };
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

  removePlayerInLobby(playerId: string): void {
    const target = this.state.players.find((p) => p.id === playerId);
    const next = removePlayerInLobby(this.state, playerId);
    if (next === this.state) return;
    if (
      target &&
      target.deviceId !== this.state.hostDeviceId &&
      !next.devices[target.deviceId]
    ) {
      const peer = this.activePeers.get(target.deviceId);
      if (peer) {
        this.activePeers.delete(target.deviceId);
        peer.close();
      }
      for (const [slotId, slot] of Array.from(this.pendingSlots.entries())) {
        if (slot.boundDeviceId === target.deviceId) {
          this.cleanupPendingSlot(slotId);
        }
      }
    }
    this.setState(next);
  }

  startNextGame(): void {
    const next = startNextGame(this.state);
    if (next === this.state) return;
    this.setState(next);
    this.flash(
      'success',
      `Game ${next.gameNumber} started! Tokens reset — all players stayed connected.`,
    );
  }

  returnToTableLobby(): void {
    const next = returnToTableLobby(this.state);
    if (next === this.state) return;
    this.setState(next);
    this.flash(
      'success',
      `Returned to Table Lobby for Game ${next.gameNumber} — seats unlocked.`,
    );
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
      // Close active WebRTC peer and cancel any pending bound upgrade slot so stale sockets can't flip transport back
      const existing = this.activePeers.get(deviceId);
      if (existing) {
        this.activePeers.delete(deviceId);
        existing.close();
      }
      for (const slot of Array.from(this.pendingSlots.values())) {
        if (slot.boundDeviceId === deviceId) {
          this.cleanupPendingSlot(slot.slotId);
        }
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
        ? 'Switched device to Offline QR mode.'
        : 'Switched device to Live Wi-Fi (re-pair via QR if offline).',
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
    // Close any unused Lobby Join QR offer slot (keep upgrading pre-registered C1: peers alive!)
    if (this.activePairingSlotId) {
      const slot = this.pendingSlots.get(this.activePairingSlotId);
      if (slot && !slot.boundDeviceId) {
        this.cleanupPendingSlot(slot.slotId);
      } else {
        this.activePairingSlotId = null;
      }
    }
    this.setState(next);
    this.flash('success', `Game ${next.gameNumber || 1} started — remote device seats are now locked.`);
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
    this.setState(commitRoundAndAdvance(this.state, this.deps.clock.now()));
  }

  // ---------------------------------------------------------------------------
  // Incoming RPC Processing (Shared by Live Wi-Fi & Offline QR)
  // ---------------------------------------------------------------------------

  private applyIncomingRpc(
    rpc: ClientRpc,
    pendingSlot?: PendingSlot,
  ): { error: string | null; duplicate?: boolean } {
    // Enforce WebRTC channel -> deviceId binding to block spoofing across peers
    if (pendingSlot && pendingSlot.boundDeviceId !== null) {
      if (rpc.type === 'JOIN_DEVICE' || rpc.deviceId !== pendingSlot.boundDeviceId) {
        return { error: 'Rejected spoofed or duplicate join on an already-bound Live Wi-Fi channel.' };
      }
    }

    const res = applyClientRpc(this.state, rpc, this.deps.clock.now(), this.deps.ids.nextId);
    if (!res.accepted) {
      const err = res.error ?? 'Rejected update.';
      this.flash('error', err);
      return { error: err };
    }

    // Bind and promote pending WebRTC peer ONLY after JOIN_DEVICE succeeds
    let promoted = false;
    if (pendingSlot && rpc.type === 'JOIN_DEVICE') {
      const previous = this.activePeers.get(rpc.deviceId);
      if (res.duplicate && previous && previous.isOpen && previous !== pendingSlot.peer) {
        return { error: 'Rejected duplicate join while an active connection exists for this device.' };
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
      this.flash(
        'success',
        `${names} ${verb} via ${rpc.transport === 'webrtc' ? 'Live Wi-Fi' : 'Offline QR'}!`,
      );
    } else if (rpc.type === 'SUBMIT_ESTIMATES') {
      this.flash('success', `Received ${rpc.entries.length} estimate${rpc.entries.length === 1 ? '' : 's'}!`);
    } else if (rpc.type === 'SUBMIT_BETS') {
      this.flash('success', `Locked in ${rpc.entries.length} bet${rpc.entries.length === 1 ? '' : 's'} (hidden until Reveal).`);
    }
    this.emit();
    return { error: null, duplicate: res.duplicate };
  }

  ingestClientQr(raw: string): string | null {
    try {
      const decoded = decodeRpcQr(raw);
      if (!isClientRpc(decoded)) {
        return 'That is a Host Sync QR, not a Player Return or Pick QR.';
      }
      return this.applyIncomingRpc(decoded).error;
    } catch (err) {
      return err instanceof Error ? err.message : 'Could not decode QR code.';
    }
  }

  /**
   * Unified Host scanner entrypoint:
   * - `C1:` combined Return QR -> registers player(s) IMMEDIATELY in Offline QR mode,
   *   then upgrades to Live Wi-Fi automatically in the background (or falls back cleanly).
   * - `W1:` Answer QR -> delegates to acceptPairingAnswer (mid-game re-pair).
   * - `E1:` (or URL-wrapped `E1:`) -> delegates to ingestClientQr.
   */
  async ingestReturnOrClientQr(raw: string): Promise<string | null> {
    const trimmed = raw.trim();
    if (trimmed.startsWith('W1:')) {
      return this.acceptPairingAnswer(trimmed);
    }
    if (!trimmed.startsWith('C1:')) {
      return this.ingestClientQr(trimmed);
    }

    let decoded: ReturnType<typeof decodeCombinedReturnQr>;
    try {
      decoded = decodeCombinedReturnQr(trimmed);
    } catch (err) {
      logDiag('error', 'qr', 'combined:decode_error', {
        error: err instanceof Error ? err.message : String(err),
      });
      return err instanceof Error ? err.message : 'Could not read combined Return QR.';
    }
    if (!decoded) return 'Could not read combined Return QR.';

    const { joinRpc, answerToken } = decoded;
    // Step 1: Register immediately in Offline QR mode so the player can play even if Wi-Fi fails
    const reg = this.applyIncomingRpc({ ...joinRpc, transport: 'qr' });
    if (reg.error) return reg.error;
    // Do not steal/destroy the next player's pending Lobby Offer on duplicate scan!
    if (reg.duplicate) return null;

    // Close any stale open live peer or older bound upgrade slot when a higher-seq C1: resets transport to Offline QR
    const existingPeer = this.activePeers.get(joinRpc.deviceId);
    if (existingPeer) {
      this.activePeers.delete(joinRpc.deviceId);
      existingPeer.close();
    }
    for (const pending of Array.from(this.pendingSlots.values())) {
      if (pending.slotId !== this.activePairingSlotId && pending.boundDeviceId === joinRpc.deviceId) {
        this.cleanupPendingSlot(pending.slotId);
      }
    }

    const names = joinRpc.players.map((p) => p.name).join(', ');

    // Step 2: Upgrade to Live Wi-Fi in the background using the current pending offer slot
    const slot = this.activePairingSlotId
      ? this.pendingSlots.get(this.activePairingSlotId) ?? null
      : null;

    if (!slot || !slot.offerToken) {
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: this.deps.peers.isSupported(),
          stage: 'offer_mismatch',
          errorMessage: 'No active pending offer slot when scanning combined Return QR',
          now: this.deps.clock.now(),
        }),
      );
      this.flash(
        'warn',
        `${names} joined in Offline QR mode — Live Wi-Fi offer was already used or unavailable.`,
        true,
      );
      return null;
    }

    // Reserve slot for this device and immediately prepare a fresh Join QR for the next friend
    slot.boundDeviceId = joinRpc.deviceId;
    slot.preRegisteredNames = names;
    this.activePairingSlotId = null;

    try {
      await slot.peer.acceptAnswerToken(answerToken);
      if (this.disposed) return null;
      if (!this.pendingSlots.has(slot.slotId)) {
        // Peer may have promoted synchronously during acceptAnswerToken; still prepare next QR
        if (this.state.phase === 'lobby') {
          void this.prepareLobbyJoinQr(false);
        }
        return null;
      }
      slot.step = 'connecting';
      if (slot.timeoutId) clearTimeout(slot.timeoutId);
      slot.timeoutId = setTimeout(() => {
        if (!this.disposed && this.pendingSlots.has(slot.slotId)) {
          const stats = slot.peer.getDiagnostics?.().candidateStats ?? null;
          this.cleanupPendingSlot(slot.slotId);
          recordDiagnosis(
            classifyConnectionFailure({
              webrtcSupported: this.deps.peers.isSupported(),
              stage: 'ice_timeout',
              candidateStats: stats,
              errorMessage: 'Combined Return QR handshake timed out after 12s',
              now: this.deps.clock.now(),
            }),
          );
          this.flash(
            'warn',
            `${names} joined in Offline QR mode — Live Wi-Fi couldn't connect.`,
            true,
          );
        }
      }, UNBOUND_HANDSHAKE_TIMEOUT_MS);

      this.flash(
        'success',
        `${names} joined! Upgrading to Live Wi-Fi in the background...`,
      );
      if (this.state.phase === 'lobby') {
        void this.prepareLobbyJoinQr(false);
      }
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to apply Answer SDP.';
      const stats = slot.peer.getDiagnostics?.().candidateStats ?? null;
      this.cleanupPendingSlot(slot.slotId);
      const isOfferMismatch = /ufrag|state|remote|mismatch|already/i.test(msg);
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: this.deps.peers.isSupported(),
          stage: isOfferMismatch ? 'offer_mismatch' : 'sdp_or_api',
          candidateStats: stats,
          errorMessage: msg,
          now: this.deps.clock.now(),
        }),
      );
      this.flash(
        'warn',
        `${names} joined in Offline QR mode — Live Wi-Fi couldn't pair.`,
        true,
      );
      if (this.state.phase === 'lobby') {
        void this.prepareLobbyJoinQr(false);
      }
      return null;
    }
  }

  /**
   * Automatically prepares a single unified Lobby Join QR (`#r=ROOM&w=W1:...` when WebRTC works,
   * or falls back seamlessly to `#e=E1:...` when WebRTC is unsupported or ICE gathering fails).
   */
  async prepareLobbyJoinQr(force = false): Promise<void> {
    if (this.disposed || this.state.phase !== 'lobby') return;
    if (!force && this.lobbyQrPreparing) return;
    const existing = this.activePairingSlotId
      ? this.pendingSlots.get(this.activePairingSlotId) ?? null
      : null;
    if (!force && existing?.offerToken) return;

    if (!this.deps.peers.isSupported()) {
      this.lobbyQrError = 'Live Wi-Fi unavailable in this browser — using Offline QR.';
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: false,
          stage: 'support',
          now: this.deps.clock.now(),
        }),
      );
      this.emit();
      return;
    }

    const gen = ++this.lobbyQrPrepGen;
    this.lobbyQrPreparing = true;
    this.lobbyQrError = null;
    this.emit();
    try {
      await this.startWebRtcPairing(true);
    } finally {
      if (this.lobbyQrPrepGen === gen) {
        this.lobbyQrPreparing = false;
        this.emit();
      }
    }
  }

  encodeSyncQr(): string {
    return buildSyncQrLink(encodeRpcQr(buildHostSnapshot(this.state)), this.deps.getBaseUrl());
  }

  // ---------------------------------------------------------------------------
  // WebRTC Pairing Lifecycle
  // ---------------------------------------------------------------------------

  async startWebRtcPairing(silent = false): Promise<void> {
    if (!this.deps.peers.isSupported()) {
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: false,
          stage: 'support',
          now: this.deps.clock.now(),
        }),
      );
      if (!silent) {
        this.flash(
          'warn',
          'Live Wi-Fi is unavailable in this browser. Offline QR works everywhere.',
          true,
        );
      }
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
              // Drop upgrading peer if player was removed in Lobby before ICE finished
              if (!hasOwn(this.state.devices, slot.boundDeviceId)) {
                this.cleanupPendingSlot(slot.slotId);
                return;
              }
              // Promote pre-registered C1: peer to activePeers when Live Wi-Fi opens
              if (this.pendingSlots.has(slot.slotId)) {
                if (slot.timeoutId) clearTimeout(slot.timeoutId);
                const preNames = slot.preRegisteredNames;
                slot.preRegisteredNames = undefined;
                this.pendingSlots.delete(slot.slotId);
                const prev = this.activePeers.get(slot.boundDeviceId);
                if (prev && prev !== peer) prev.close();
                this.activePeers.set(slot.boundDeviceId, peer);
                const prevRev = this.state.rev;
                const next = setDeviceTransport(
                  this.state,
                  slot.boundDeviceId,
                  'webrtc',
                  true,
                  this.deps.clock.now(),
                );
                this.setState(next);
                if (next.rev === prevRev) {
                  peer.send(buildHostSnapshot(this.state));
                }
                if (preNames) {
                  this.flash('success', `${preNames} connected over Live Wi-Fi!`);
                }
                return;
              }
              if (this.activePeers.get(slot.boundDeviceId) === peer) {
                const next = setDeviceConnected(this.state, slot.boundDeviceId, true, this.deps.clock.now());
                this.setState(next);
                peer.send(buildHostSnapshot(this.state));
              }
            }
            return;
          }

          if (status === 'disconnected' || status === 'failed' || status === 'closed') {
            if (slot.boundDeviceId && !this.pendingSlots.has(slot.slotId)) {
              if (this.activePeers.get(slot.boundDeviceId) === peer) {
                const next = setDeviceConnected(this.state, slot.boundDeviceId, false, this.deps.clock.now());
                this.setState(next);
              }
            } else if (this.pendingSlots.has(slot.slotId)) {
              const stats = peer.getDiagnostics?.().candidateStats ?? null;
              const wasPreRegistered = slot.preRegisteredNames;
              this.cleanupPendingSlot(slotId);
              recordDiagnosis(
                classifyConnectionFailure({
                  webrtcSupported: true,
                  stage: 'ice_failed',
                  candidateStats: stats,
                  errorMessage: `Pending WebRTC peer transitioned to ${status}`,
                  now: this.deps.clock.now(),
                }),
              );
              if (wasPreRegistered) {
                this.flash(
                  'warn',
                  `${wasPreRegistered} stayed in Offline QR mode — Live Wi-Fi couldn't connect.`,
                  true,
                );
              } else {
                this.flash(
                  'error',
                  'Live Wi-Fi pairing failed. Try a Phone Hotspot or keep playing in Offline QR mode.',
                  true,
                );
              }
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
                this.flash('warn', 'Ignored unexpected message from paired Live Wi-Fi peer.');
                return;
              }
              this.applyIncomingRpc(msg);
            } else {
              const res = this.applyIncomingRpc(msg, slot);
              // Close rejected unbound peer immediately so Player sees disconnect instead of false "Connected"
              if (res.error && slot.boundDeviceId === null) {
                this.cleanupPendingSlot(slotId);
              }
            }
          } catch {
            this.flash('warn', 'Ignored malformed message over Live Wi-Fi.');
          }
        },
        onWarning: () => {
          if (this.disposed) return;
          this.flash('warn', 'Ignored malformed or oversized frame over WebRTC.');
        },
        onError: (err) => {
          if (this.disposed) return;
          logDiag('warn', 'webrtc', 'host:peer_error', { message: err.message });
          if (!slot.boundDeviceId || this.pendingSlots.has(slot.slotId)) {
            const stats = peer.getDiagnostics?.().candidateStats ?? null;
            const wasPreRegistered = slot.preRegisteredNames;
            this.cleanupPendingSlot(slotId);
            recordDiagnosis(
              classifyConnectionFailure({
                webrtcSupported: true,
                stage: 'sdp_or_api',
                candidateStats: stats,
                errorMessage: err.message,
                now: this.deps.clock.now(),
              }),
            );
            this.flash(
              wasPreRegistered ? 'warn' : 'error',
              wasPreRegistered
                ? `${wasPreRegistered} stayed in Offline QR mode after a Wi-Fi error.`
                : 'Live Wi-Fi pairing error. Offline QR backup is ready anytime.',
              true,
            );
          } else {
            this.flash('warn', 'Live Wi-Fi hiccup — that player can send an Offline QR anytime.');
          }
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to initialize WebRTC peer.';
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: this.deps.peers.isSupported(),
          stage: 'sdp_or_api',
          errorMessage: msg,
          now: this.deps.clock.now(),
        }),
      );
      this.lobbyQrError = msg;
      if (!silent) this.flash('error', msg, true);
      return;
    }

    slot.peer = peer;
    while (this.pendingSlots.size >= MAX_PENDING_SLOTS) {
      let evictId: string | null = null;
      for (const [id, existing] of this.pendingSlots.entries()) {
        if (id !== this.activePairingSlotId && !existing.boundDeviceId) {
          evictId = id;
          break;
        }
      }
      if (!evictId) {
        for (const id of this.pendingSlots.keys()) {
          if (id !== this.activePairingSlotId) {
            evictId = id;
            break;
          }
        }
      }
      if (!evictId) {
        evictId = this.pendingSlots.keys().next().value ?? null;
      }
      if (!evictId) break;
      this.cleanupPendingSlot(evictId);
    }
    this.pendingSlots.set(slotId, slot);
    // Track slot immediately so cancelWebRtcPairing() works even during ICE gathering
    this.activePairingSlotId = slotId;

    try {
      const offerToken = await peer.createOfferToken();
      if (
        this.disposed ||
        !this.pendingSlots.has(slotId) ||
        (silent && this.state.phase !== 'lobby')
      ) {
        this.cleanupPendingSlot(slotId);
        return;
      }
      slot.offerToken = offerToken;
      slot.step = 'show_offer';
      this.lobbyQrError = null;
      this.emit();
    } catch (err) {
      if (this.disposed || !this.pendingSlots.has(slotId)) {
        this.cleanupPendingSlot(slotId);
        return;
      }
      const msg = err instanceof Error ? err.message : 'Failed to create WebRTC offer.';
      if (msg === 'Peer closed.') {
        this.cleanupPendingSlot(slotId);
        return;
      }
      const stats = peer.getDiagnostics?.().candidateStats ?? null;
      this.cleanupPendingSlot(slotId);
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: true,
          stage: /no local wi-fi udp candidates/i.test(msg) ? 'gather' : 'sdp_or_api',
          candidateStats: stats,
          errorMessage: msg,
          now: this.deps.clock.now(),
        }),
      );
      this.lobbyQrError = msg;
      if (!silent) this.flash('error', msg, true);
      else this.emit();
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
            const stats = slot.peer.getDiagnostics?.().candidateStats ?? null;
            this.cleanupPendingSlot(slot.slotId);
            recordDiagnosis(
              classifyConnectionFailure({
                webrtcSupported: true,
                stage: 'ice_timeout',
                candidateStats: stats,
                errorMessage: 'Pairing handshake timed out',
                now: this.deps.clock.now(),
              }),
            );
            this.flash(
              'error',
              'Live Wi-Fi handshake timed out. Try a Phone Hotspot or use Offline QR mode.',
              true,
            );
          }
        }, UNBOUND_HANDSHAKE_TIMEOUT_MS);
        this.flash('success', 'Pairing answer accepted — waiting for Live Wi-Fi channel...');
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
    this.lobbyQrPrepGen += 1;
    this.lobbyQrPreparing = false;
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
