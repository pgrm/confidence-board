import { isColorTaken, normalizeColor, pickUniqueColor } from '../engine/helpers';
import { parseSmartNumber } from '../engine/numberParser';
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
  updatePlayerProfile as reduceUpdatePlayerProfile,
  updateRoomConfig,
} from '../engine/reducer';
import {
  hasOwn,
  type BetEntry,
  type ClientRpc,
  type EstimateEntry,
  type Player,
  type RemoteTransportKind,
  type RoomState,
  type RoundMode,
} from '../engine/types';
import { logDiag } from '../protocol/diagnostics';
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
  type SessionDeps,
} from './deps';
import { HostPeerPool, type PendingSlot } from './hostPeerPool';

export interface DisconnectedDeviceInfo {
  deviceId: string;
  names: string;
  playerIds: string[];
}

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
    offerGeneration: number;
    upgradingNames: string | null;
  };
  disconnectedDevices: DisconnectedDeviceInfo[];
  hostLocalPlayers: Player[];
  readerPlayer: Player | null;
  lockedCount: number;
  allPlayersLocked: boolean;
  sortedStandings: Player[];
}

/**
 * Deep module owning all Host session state synchronously:
 * - RoomState (eliminates React stale-ref lost-update races)
 * - rev-gated snapshot broadcasts & localStorage persistence
 * - Delegates WebRTC peer lifecycle & C1: background upgrades to HostPeerPool
 */
export class HostController {
  private readonly deps: SessionDeps;
  private readonly listeners = new Set<() => void>();
  private readonly peerPool: HostPeerPool;

  private state: RoomState;
  private lastBroadcastRev: number;
  private lastSavedState: RoomState | null = null;
  private banner: Banner | null = null;
  private disposed = false;
  private cachedSnapshot: HostViewSnapshot;

  constructor(initialState: RoomState, deps: Partial<SessionDeps> = {}) {
    this.deps = { ...defaultSessionDeps, ...deps };
    this.state = resetRemoteConnections(initialState);
    this.lastBroadcastRev = this.state.rev;
    this.peerPool = new HostPeerPool(this.deps, {
      getStatePhase: () => this.state.phase,
      hasDevice: (deviceId) => hasOwn(this.state.devices, deviceId),
      buildSnapshot: () => buildHostSnapshot(this.state),
      onIncomingRpc: (rpc, slot) => this.applyIncomingRpc(rpc, slot),
      onPeerPromotedFromUpgrade: (deviceId, preNames) => {
        const prevRev = this.state.rev;
        const next = setDeviceTransport(
          this.state,
          deviceId,
          'webrtc',
          true,
          this.deps.clock.now(),
        );
        this.setState(next);
        if (next.rev === prevRev) {
          this.peerPool.activePeers.get(deviceId)?.send(buildHostSnapshot(this.state));
        }
        if (preNames) {
          this.flash('success', `${preNames} connected over Live Wi-Fi!`);
        }
      },
      onPeerConnectedChange: (deviceId, connected) => {
        const prevConnected = this.state.devices[deviceId]?.connected;
        this.setState(setDeviceConnected(this.state, deviceId, connected, this.deps.clock.now()));
        if (!connected && prevConnected !== false) {
          const names = this.state.players
            .filter((p) => p.deviceId === deviceId)
            .map((p) => p.name)
            .join(', ');
          if (names) {
            this.flash(
              'warn',
              `${names} disconnected from Live Wi-Fi (screen lock or Wi-Fi drop). Tap Reconnect below.`,
            );
          }
        }
      },
      onFlash: (kind, text, showDiag) => this.flash(kind, text, showDiag),
      onEmit: () => this.emit(),
    });
    this.persistIfNeeded();
    this.cachedSnapshot = this.buildViewSnapshot();
  }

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
    const disconnectedDevices: DisconnectedDeviceInfo[] = [];
    for (const dev of Object.values(s.devices)) {
      if (dev.isHost || dev.transport !== 'webrtc' || dev.connected) continue;
      const owned = s.players.filter((p) => p.deviceId === dev.id);
      if (owned.length === 0) continue;
      disconnectedDevices.push({
        deviceId: dev.id,
        names: owned.map((p) => p.name).join(', '),
        playerIds: owned.map((p) => p.id),
      });
    }

    const qrMeta = this.peerPool.getLobbyQrMeta();
    const activePending = qrMeta.activePending;
    const offerQrValue = activePending?.offerToken
      ? buildOfferQrLink(s.roomId, activePending.offerToken, this.deps.getBaseUrl())
      : '';
    const fallbackSyncValue =
      s.phase === 'lobby'
        ? buildSyncQrLink(encodeRpcQr(buildHostSnapshot(s)), this.deps.getBaseUrl())
        : '';
    const lobbyJoinQr = activePending?.offerToken
      ? {
          value: offerQrValue,
          hasWebRtcOffer: true,
          ready: true,
          error: null,
          offerGeneration: qrMeta.offerGeneration,
          upgradingNames: qrMeta.upgradingNames,
        }
      : qrMeta.preparing
        ? {
            value: fallbackSyncValue,
            hasWebRtcOffer: false,
            ready: false,
            error: null,
            offerGeneration: qrMeta.offerGeneration,
            upgradingNames: qrMeta.upgradingNames,
          }
        : {
            value: fallbackSyncValue,
            hasWebRtcOffer: false,
            ready: Boolean(fallbackSyncValue),
            error: qrMeta.error,
            offerGeneration: qrMeta.offerGeneration,
            upgradingNames: qrMeta.upgradingNames,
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
      disconnectedDevices,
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
      this.peerPool.broadcastSnapshot(buildHostSnapshot(this.state));
    }
    this.emit();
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

  addLocalPlayer(name: string, color?: string): boolean {
    if (this.state.displayOnly) return false;
    const usedColors = new Set(this.state.players.map((p) => normalizeColor(p.color)));
    if (color !== undefined && usedColors.has(normalizeColor(color))) {
      const owner = isColorTaken(this.state.players, color);
      this.flash('warn', `That color is already taken by ${owner?.name ?? 'another player'}.`);
      return false;
    }
    const nextColor = color ?? pickUniqueColor(usedColors);
    const next = addHostLocalPlayer(this.state, name, nextColor, this.deps.ids.nextId);
    if (next === this.state) return false;
    this.setState(next);
    return true;
  }

  updatePlayerProfile(
    playerId: string,
    patch: { name?: string; color?: string },
  ): string | null {
    const res = reduceUpdatePlayerProfile(this.state, playerId, patch);
    if (res.error) {
      this.flash('error', res.error);
      return res.error;
    }
    if (res.state !== this.state) {
      this.setState(res.state);
      const updated = res.state.players.find((p) => p.id === playerId);
      if (updated) {
        this.flash('success', `Updated ${updated.name}'s profile.`);
      }
    }
    return null;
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
      this.peerPool.closeDevicePeers(target.deviceId, 'removed_in_lobby');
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
      this.peerPool.closeDevicePeers(deviceId, 'host_switched_to_qr');
    }
    const connectedOverride =
      transport === 'webrtc' ? (this.peerPool.activePeers.get(deviceId)?.isOpen ?? false) : undefined;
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
    this.peerPool.onEnterGame();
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
    this.flash('success', 'Local estimate locked in.');
  }

  submitLocalBets(entries: BetEntry[]): void {
    const next = submitHostLocalBets(this.state, entries);
    if (next === this.state) return;
    this.setState(next);
    this.flash('success', 'Local bet locked in (hidden until Reveal).');
  }

  revealEstimates(): void {
    this.setState(revealEstimates(this.state));
  }

  startNumberLineBetting(): void {
    this.setState(startNumberLineBetting(this.state));
  }

  revealWithAnswer(input: { answer?: string; rawNumber?: string; allowEmpty?: boolean }): boolean {
    if (Object.keys(this.state.activeRound.bets).length === 0 && !input.allowEmpty) {
      this.flash('error', 'No bets locked in yet — wait for players or confirm empty reveal.');
      return false;
    }
    if (this.state.activeRound.mode === 'number_line') {
      const parsed = parseSmartNumber(input.rawNumber ?? '');
      if (!parsed) {
        this.flash('error', 'Enter a valid numeric answer (e.g. 384400, 1.5k, 71%).');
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

  private applyIncomingRpc(
    rpc: ClientRpc,
    pendingSlot?: PendingSlot,
  ): { error: string | null; duplicate?: boolean } {
    if (pendingSlot && pendingSlot.boundDeviceId !== null) {
      if (rpc.type === 'JOIN_DEVICE' || rpc.deviceId !== pendingSlot.boundDeviceId) {
        return { error: 'Rejected spoofed or duplicate join on an already-bound Live Wi-Fi channel.' };
      }
    }

    const res = applyClientRpc(this.state, rpc, this.deps.clock.now(), this.deps.ids.nextId);
    if (!res.accepted) {
      const err = res.error ?? 'Rejected update.';
      const activePeer = this.peerPool.activePeers.get(rpc.deviceId);
      if (activePeer?.isOpen) {
        activePeer.send(buildHostSnapshot(this.state));
      }
      this.flash('error', err);
      return { error: err };
    }

    let promoted = false;
    if (pendingSlot && rpc.type === 'JOIN_DEVICE') {
      const previous = this.peerPool.activePeers.get(rpc.deviceId);
      if (res.duplicate && previous && previous.isOpen && previous !== pendingSlot.peer) {
        return { error: 'Rejected duplicate join while an active connection exists for this device.' };
      }
      promoted = this.peerPool.promotePeerFromJoinRpc(rpc.deviceId, pendingSlot);
    }

    const prevRev = this.state.rev;
    this.state = res.state;
    this.persistIfNeeded();
    if (this.state.rev > prevRev) {
      this.lastBroadcastRev = this.state.rev;
      this.peerPool.broadcastSnapshot(buildHostSnapshot(this.state));
    } else if (promoted && pendingSlot?.peer.isOpen) {
      pendingSlot.peer.send(buildHostSnapshot(this.state));
    }

    if (res.duplicate) {
      this.flash(
        'warn',
        `Already received this ${rpc.type === 'SUBMIT_BETS' ? 'bet' : 'update'} (duplicate ignored).`,
      );
    } else if (rpc.type === 'JOIN_DEVICE') {
      const assignedPlayers = res.state.players.filter((p) => p.deviceId === rpc.deviceId);
      const colorAdjusted = rpc.players.some((inp, idx) => {
        const assigned = assignedPlayers.find((p) =>
          inp.id ? p.id === inp.id : p.name === inp.name.trim(),
        ) ?? assignedPlayers[idx];
        return assigned && normalizeColor(assigned.color) !== normalizeColor(inp.color);
      });
      const names = rpc.players.map((p) => p.name).join(', ');
      const verb = this.state.phase === 'lobby' ? 'joined' : 'reconnected';
      this.flash(
        colorAdjusted ? 'warn' : 'success',
        `${names} ${verb} via ${rpc.transport === 'webrtc' ? 'Live Wi-Fi' : 'Offline QR'}!${
          colorAdjusted ? ' (Color adjusted to avoid duplicate.)' : ''
        }`,
      );
    } else if (rpc.type === 'UPDATE_PROFILE') {
      const names = rpc.players.map((p) => p.name).join(', ');
      this.flash('success', `Updated profile for ${names}.`);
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
    const reg = this.applyIncomingRpc({ ...joinRpc, transport: 'qr' });
    if (reg.error) return reg.error;
    if (reg.duplicate) return null;

    // Close only THIS device's previous peer/upgrade slot — never another player's peer
    const existingPeer = this.peerPool.activePeers.get(joinRpc.deviceId);
    if (existingPeer) {
      this.peerPool.activePeers.delete(joinRpc.deviceId);
      existingPeer.close(false, 'replaced_by_c1');
    }
    this.peerPool.cancelOtherBoundUpgrades(joinRpc.deviceId);

    const names = joinRpc.players.map((p) => p.name).join(', ');
    await this.peerPool.upgradePreRegisteredPeer(joinRpc.deviceId, names, answerToken);
    return null;
  }

  prepareLobbyJoinQr(force = false): Promise<void> {
    return this.peerPool.prepareLobbyJoinQr(force);
  }

  encodeSyncQr(): string {
    return buildSyncQrLink(encodeRpcQr(buildHostSnapshot(this.state)), this.deps.getBaseUrl());
  }

  startWebRtcPairing(silent = false): Promise<void> {
    return this.peerPool.startWebRtcPairing(silent);
  }

  openAnswerScanner(): void {
    this.peerPool.openAnswerScanner();
  }

  backToOfferDisplay(): void {
    this.peerPool.backToOfferDisplay();
  }

  acceptPairingAnswer(raw: string): Promise<string | null> {
    return this.peerPool.acceptPairingAnswer(raw);
  }

  cancelWebRtcPairing(): void {
    this.peerPool.cancelWebRtcPairing();
  }

  activate(): void {
    this.disposed = false;
    this.peerPool.activate();
  }

  deactivate(): void {
    this.disposed = true;
    this.peerPool.deactivate();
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
