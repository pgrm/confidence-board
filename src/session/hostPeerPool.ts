import type { ClientRpc, HostSnapshot } from '../engine/types';
import { classifyConnectionFailure, logDiag, recordDiagnosis } from '../protocol/diagnostics';
import { isClientRpc } from '../protocol/qrCodec';
import { decompressSdp, extractAnswerOfferTag, extractSdpUfrag } from '../protocol/sdpCodec';
import { AsyncAttemptGuard } from './asyncGuard';
import type { Banner, PeerLike, SessionDeps } from './deps';

export interface PendingSlot {
  slotId: string;
  peer: PeerLike;
  boundDeviceId: string | null;
  preRegisteredNames?: string;
  offerToken: string;
  step: 'show_offer' | 'scan_answer' | 'connecting';
  timeoutId?: ReturnType<typeof setTimeout>;
}

const UNBOUND_HANDSHAKE_TIMEOUT_MS = 12000;
const DEFAULT_NEXT_OFFER_DELAY_MS = 1200;
export const MAX_PENDING_SLOTS = 16;

export interface HostPeerPoolHooks {
  getStatePhase: () => string;
  hasDevice: (deviceId: string) => boolean;
  buildSnapshot: () => HostSnapshot;
  onIncomingRpc: (rpc: ClientRpc, pendingSlot?: PendingSlot) => { error: string | null; duplicate?: boolean };
  onPeerPromotedFromUpgrade: (deviceId: string, preNames?: string) => void;
  onPeerConnectedChange: (deviceId: string, connected: boolean) => void;
  onFlash: (kind: Banner['kind'], text: string, showDiagnostics?: boolean) => void;
  onEmit: () => void;
}

/**
 * Owns all Host WebRTC peer slots, active peer map, serialized Lobby Offer generation,
 * and clean C1: background upgrade scheduling so adding Phone 2 never drops Phone 1.
 */
export class HostPeerPool {
  readonly activePeers = new Map<string, PeerLike>();
  readonly pendingSlots = new Map<string, PendingSlot>();
  private readonly usedOfferUfrags = new Map<string, { generation: number; names: string }>();
  private readonly prepGuard = new AsyncAttemptGuard();
  private activePairingSlotId: string | null = null;
  private acceptingSlotId: string | null = null;
  private nextOfferTimerId: ReturnType<typeof setTimeout> | null = null;
  private nextOfferQueued = false;
  private lobbyQrError: string | null = null;
  private lobbyQrPreparing = false;
  private offerGeneration = 0;

  constructor(
    private readonly deps: SessionDeps,
    private readonly hooks: HostPeerPoolHooks,
  ) {}

  getActivePairingSlot(): PendingSlot | null {
    return this.activePairingSlotId ? this.pendingSlots.get(this.activePairingSlotId) ?? null : null;
  }

  private getSlotOfferTag(slot: PendingSlot): string | null {
    const fromPeer = slot.peer.getOfferUfrag?.() ?? null;
    if (fromPeer) return fromPeer;
    if (!slot.offerToken) return null;
    try {
      return extractSdpUfrag(decompressSdp(slot.offerToken).sdp ?? '');
    } catch {
      return null;
    }
  }

  private describeStaleOffer(answerOfferTag: string): string {
    const prior = this.usedOfferUfrags.get(answerOfferTag);
    return prior
      ? `Join QR #${prior.generation} (already used by ${prior.names})`
      : 'an earlier Join QR';
  }

  getUpgradingNames(): string | null {
    const names: string[] = [];
    for (const slot of this.pendingSlots.values()) {
      if (slot.slotId !== this.activePairingSlotId && slot.preRegisteredNames) {
        names.push(slot.preRegisteredNames);
      }
    }
    return names.length > 0 ? names.join(', ') : null;
  }

  getLobbyQrMeta(): {
    activePending: PendingSlot | null;
    preparing: boolean;
    error: string | null;
    offerGeneration: number;
    upgradingNames: string | null;
  } {
    return {
      activePending: this.getActivePairingSlot(),
      preparing: this.lobbyQrPreparing || this.nextOfferQueued,
      error: this.lobbyQrError,
      offerGeneration: this.offerGeneration,
      upgradingNames: this.getUpgradingNames(),
    };
  }

  private clearNextOfferTimer(): void {
    this.nextOfferQueued = false;
    if (this.nextOfferTimerId) {
      clearTimeout(this.nextOfferTimerId);
      this.nextOfferTimerId = null;
    }
  }

  private scheduleNextLobbyOffer(immediate = false): void {
    if (this.prepGuard.isDisposed() || this.hooks.getStatePhase() !== 'lobby') return;
    if (this.getActivePairingSlot()?.offerToken) return;
    this.clearNextOfferTimer();

    const delay = immediate ? 0 : (this.deps.nextOfferDelayMs ?? DEFAULT_NEXT_OFFER_DELAY_MS);
    if (delay <= 0) {
      void this.prepareLobbyJoinQr(false);
      return;
    }
    this.nextOfferQueued = true;
    this.nextOfferTimerId = setTimeout(() => {
      this.nextOfferTimerId = null;
      this.nextOfferQueued = false;
      if (!this.prepGuard.isDisposed() && this.hooks.getStatePhase() === 'lobby') {
        void this.prepareLobbyJoinQr(false);
      }
    }, delay);
  }

  broadcastSnapshot(snap: HostSnapshot): void {
    for (const peer of this.activePeers.values()) {
      if (peer.isOpen) peer.send(snap);
    }
  }

  closeDevicePeers(deviceId: string, reason: string): void {
    const existing = this.activePeers.get(deviceId);
    if (existing) {
      this.activePeers.delete(deviceId);
      existing.close(false, reason);
    }
    for (const slot of Array.from(this.pendingSlots.values())) {
      if (slot.boundDeviceId === deviceId) {
        this.cleanupPendingSlot(slot.slotId, reason);
      }
    }
  }

  cancelOtherBoundUpgrades(deviceId: string): void {
    for (const pending of Array.from(this.pendingSlots.values())) {
      if (pending.slotId !== this.activePairingSlotId && pending.boundDeviceId === deviceId) {
        this.cleanupPendingSlot(pending.slotId, 'superseded_c1');
      }
    }
  }

  onEnterGame(): void {
    this.clearNextOfferTimer();
    if (!this.activePairingSlotId) return;
    const slot = this.pendingSlots.get(this.activePairingSlotId);
    if (slot && !slot.boundDeviceId) {
      this.cleanupPendingSlot(slot.slotId, 'game_started');
    } else {
      this.activePairingSlotId = null;
    }
  }

  promotePeerFromJoinRpc(deviceId: string, pendingSlot: PendingSlot): boolean {
    if (pendingSlot.timeoutId) {
      clearTimeout(pendingSlot.timeoutId);
      pendingSlot.timeoutId = undefined;
    }
    const previous = this.activePeers.get(deviceId);
    if (previous && previous !== pendingSlot.peer) {
      previous.close(false, 'replaced_by_reconnect');
    }
    pendingSlot.boundDeviceId = deviceId;
    this.pendingSlots.delete(pendingSlot.slotId);
    if (this.activePairingSlotId === pendingSlot.slotId) {
      this.activePairingSlotId = null;
    }
    this.activePeers.set(deviceId, pendingSlot.peer);
    logDiag('info', 'webrtc', 'host:peer_promoted', {
      deviceId,
      activePeerCount: this.activePeers.size,
      pendingSlotCount: this.pendingSlots.size,
    });
    if (this.hooks.getStatePhase() === 'lobby') {
      this.scheduleNextLobbyOffer(true);
    }
    return true;
  }

  async upgradePreRegisteredPeer(
    deviceId: string,
    names: string,
    answerToken: string,
  ): Promise<void> {
    const slot = this.getActivePairingSlot();
    if (!slot || !slot.offerToken) {
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: this.deps.peers.isSupported(),
          stage: 'offer_mismatch',
          errorMessage: 'No active pending offer slot when scanning combined Return QR',
          now: this.deps.clock.now(),
        }),
      );
      this.hooks.onFlash(
        'warn',
        `${names} joined in Offline QR mode — Live Wi-Fi offer was already used or unavailable.`,
        true,
      );
      return;
    }

    const answerOfferTag = extractAnswerOfferTag(answerToken);
    const slotOfferTag = this.getSlotOfferTag(slot);
    if (answerOfferTag && slotOfferTag && answerOfferTag !== slotOfferTag) {
      const priorInfo = this.describeStaleOffer(answerOfferTag);
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: this.deps.peers.isSupported(),
          stage: 'offer_mismatch',
          errorMessage: `Stale Return QR for ${priorInfo} (active offer is Join QR #${this.offerGeneration})`,
          now: this.deps.clock.now(),
        }),
      );
      this.hooks.onFlash(
        'warn',
        `${names} scanned ${priorInfo} and joined in Offline QR mode. To connect Live Wi-Fi, have ${names} tap "Connect Wi-Fi" and scan Join QR #${this.offerGeneration}.`,
        true,
      );
      return;
    }

    // Reserve slot for this device; next Lobby Offer spins up once this peer opens/fails (or after fallback delay)
    if (slotOfferTag) {
      this.usedOfferUfrags.set(slotOfferTag, { generation: this.offerGeneration, names });
    }
    slot.boundDeviceId = deviceId;
    slot.preRegisteredNames = names;
    this.activePairingSlotId = null;

    try {
      await slot.peer.acceptAnswerToken(answerToken);
      if (this.prepGuard.isDisposed()) return;
      if (!this.pendingSlots.has(slot.slotId)) {
        this.scheduleNextLobbyOffer(true);
        return;
      }
      slot.step = 'connecting';
      if (slot.timeoutId) clearTimeout(slot.timeoutId);
      slot.timeoutId = setTimeout(() => {
        if (!this.prepGuard.isDisposed() && this.pendingSlots.has(slot.slotId)) {
          const stats = slot.peer.getDiagnostics?.().candidateStats ?? null;
          this.cleanupPendingSlot(slot.slotId, 'upgrade_timeout');
          recordDiagnosis(
            classifyConnectionFailure({
              webrtcSupported: this.deps.peers.isSupported(),
              stage: 'ice_timeout',
              candidateStats: stats,
              errorMessage: 'Combined Return QR handshake timed out after 12s',
              now: this.deps.clock.now(),
            }),
          );
          this.hooks.onFlash(
            'warn',
            `${names} joined in Offline QR mode — Live Wi-Fi couldn't connect.`,
            true,
          );
          this.scheduleNextLobbyOffer(true);
        }
      }, UNBOUND_HANDSHAKE_TIMEOUT_MS);

      this.scheduleNextLobbyOffer(false);
      this.hooks.onFlash(
        'success',
        `${names} joined! Upgrading to Live Wi-Fi in the background...`,
      );
    } catch (err) {
      if (this.prepGuard.isDisposed()) return;
      const msg = err instanceof Error ? err.message : 'Failed to apply Answer SDP.';
      const stats = slot.peer.getDiagnostics?.().candidateStats ?? null;
      this.cleanupPendingSlot(slot.slotId, 'accept_answer_error');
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
      this.hooks.onFlash(
        'warn',
        `${names} joined in Offline QR mode — Live Wi-Fi couldn't pair.`,
        true,
      );
      this.scheduleNextLobbyOffer(true);
    }
  }

  async prepareLobbyJoinQr(force = false): Promise<void> {
    if (this.prepGuard.isDisposed() || this.hooks.getStatePhase() !== 'lobby') return;
    if (!force && this.lobbyQrPreparing) return;
    const existing = this.getActivePairingSlot();
    if (!force && existing?.offerToken) return;
    this.clearNextOfferTimer();

    if (!this.deps.peers.isSupported()) {
      this.lobbyQrError = 'Live Wi-Fi unavailable in this browser — using Offline QR.';
      recordDiagnosis(
        classifyConnectionFailure({
          webrtcSupported: false,
          stage: 'support',
          now: this.deps.clock.now(),
        }),
      );
      this.hooks.onEmit();
      return;
    }

    const gen = this.prepGuard.begin();
    this.lobbyQrPreparing = true;
    this.lobbyQrError = null;
    this.hooks.onEmit();
    try {
      await this.startWebRtcPairing(true);
    } finally {
      if (this.prepGuard.isCurrent(gen)) {
        this.lobbyQrPreparing = false;
        this.hooks.onEmit();
      }
    }
  }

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
        this.hooks.onFlash(
          'warn',
          'Live Wi-Fi is unavailable in this browser. Offline QR works everywhere.',
          true,
        );
      }
      return;
    }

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
          if (this.prepGuard.isDisposed()) return;

          if (status === 'open') {
            if (slot.boundDeviceId) {
              if (!this.hooks.hasDevice(slot.boundDeviceId)) {
                this.cleanupPendingSlot(slot.slotId, 'device_removed');
                return;
              }
              if (this.pendingSlots.has(slot.slotId)) {
                if (slot.timeoutId) clearTimeout(slot.timeoutId);
                const preNames = slot.preRegisteredNames;
                slot.preRegisteredNames = undefined;
                this.pendingSlots.delete(slot.slotId);
                const prev = this.activePeers.get(slot.boundDeviceId);
                if (prev && prev !== peer) prev.close(false, 'replaced_by_upgrade');
                this.activePeers.set(slot.boundDeviceId, peer);
                logDiag('info', 'webrtc', 'host:peer_upgraded', {
                  deviceId: slot.boundDeviceId,
                  activePeerCount: this.activePeers.size,
                  pendingSlotCount: this.pendingSlots.size,
                });
                this.hooks.onPeerPromotedFromUpgrade(slot.boundDeviceId, preNames);
                this.scheduleNextLobbyOffer(true);
                return;
              }
              if (this.activePeers.get(slot.boundDeviceId) === peer) {
                this.hooks.onPeerConnectedChange(slot.boundDeviceId, true);
                peer.send(this.hooks.buildSnapshot());
              }
            }
            return;
          }

          if (status === 'disconnected' || status === 'failed' || status === 'closed') {
            if (slot.boundDeviceId && !this.pendingSlots.has(slot.slotId)) {
              if (this.activePeers.get(slot.boundDeviceId) === peer) {
                logDiag('warn', 'webrtc', 'host:active_peer_status', {
                  deviceId: slot.boundDeviceId,
                  status,
                  activePeerCount: this.activePeers.size,
                });
                this.hooks.onPeerConnectedChange(slot.boundDeviceId, false);
              }
            } else if (this.pendingSlots.has(slot.slotId)) {
              const stats = peer.getDiagnostics?.().candidateStats ?? null;
              const wasPreRegistered = slot.preRegisteredNames;
              this.cleanupPendingSlot(slotId, `pending_${status}`);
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
                this.hooks.onFlash(
                  'warn',
                  `${wasPreRegistered} stayed in Offline QR mode — Live Wi-Fi couldn't connect.`,
                  true,
                );
                this.scheduleNextLobbyOffer(true);
              } else {
                this.hooks.onFlash(
                  'error',
                  'Live Wi-Fi pairing failed. Try a Phone Hotspot or keep playing in Offline QR mode.',
                  true,
                );
              }
            }
          }
        },
        onMessage: (msg) => {
          if (this.prepGuard.isDisposed()) return;
          try {
            if (!isClientRpc(msg)) return;
            const activeBound = slot.boundDeviceId;
            if (activeBound) {
              if (msg.type === 'JOIN_DEVICE' || msg.deviceId !== activeBound) {
                this.hooks.onFlash('warn', 'Ignored unexpected message from paired Live Wi-Fi peer.');
                return;
              }
              this.hooks.onIncomingRpc(msg);
            } else {
              const res = this.hooks.onIncomingRpc(msg, slot);
              if (res.error && slot.boundDeviceId === null) {
                this.cleanupPendingSlot(slotId, 'rejected_unbound_join');
              }
            }
          } catch {
            this.hooks.onFlash('warn', 'Ignored malformed message over Live Wi-Fi.');
          }
        },
        onWarning: () => {
          if (this.prepGuard.isDisposed()) return;
          this.hooks.onFlash('warn', 'Ignored malformed or oversized frame over WebRTC.');
        },
        onError: (err) => {
          if (this.prepGuard.isDisposed()) return;
          logDiag('warn', 'webrtc', 'host:peer_error', {
            message: err.message,
            activePeerCount: this.activePeers.size,
            pendingSlotCount: this.pendingSlots.size,
          });
          if (!slot.boundDeviceId || this.pendingSlots.has(slot.slotId)) {
            const stats = peer.getDiagnostics?.().candidateStats ?? null;
            const wasPreRegistered = slot.preRegisteredNames;
            this.cleanupPendingSlot(slotId, 'pending_error');
            recordDiagnosis(
              classifyConnectionFailure({
                webrtcSupported: true,
                stage: 'sdp_or_api',
                candidateStats: stats,
                errorMessage: err.message,
                now: this.deps.clock.now(),
              }),
            );
            this.hooks.onFlash(
              wasPreRegistered ? 'warn' : 'error',
              wasPreRegistered
                ? `${wasPreRegistered} stayed in Offline QR mode after a Wi-Fi error.`
                : 'Live Wi-Fi pairing error. Offline QR backup is ready anytime.',
              true,
            );
            if (wasPreRegistered) this.scheduleNextLobbyOffer(true);
          } else {
            this.hooks.onFlash('warn', 'Live Wi-Fi hiccup — that player can send an Offline QR anytime.');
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
      if (!silent) this.hooks.onFlash('error', msg, true);
      return;
    }

    slot.peer = peer;
    while (this.pendingSlots.size >= MAX_PENDING_SLOTS) {
      let evictId: string | null = null;
      let fallbackBoundId: string | null = null;
      for (const [id, existing] of this.pendingSlots.entries()) {
        if (!existing.boundDeviceId) {
          evictId = id;
          break;
        }
        fallbackBoundId ??= id;
      }
      this.cleanupPendingSlot((evictId ?? fallbackBoundId)!, 'pending_cap_evicted');
    }
    this.pendingSlots.set(slotId, slot);
    this.activePairingSlotId = slotId;

    try {
      const offerToken = await peer.createOfferToken();
      if (
        this.prepGuard.isDisposed() ||
        !this.pendingSlots.has(slotId) ||
        (silent && this.hooks.getStatePhase() !== 'lobby')
      ) {
        this.cleanupPendingSlot(slotId, 'offer_cancelled');
        return;
      }
      slot.offerToken = offerToken;
      slot.step = 'show_offer';
      this.offerGeneration += 1;
      this.lobbyQrError = null;
      this.hooks.onEmit();
    } catch (err) {
      if (this.prepGuard.isDisposed() || !this.pendingSlots.has(slotId)) {
        this.cleanupPendingSlot(slotId, 'offer_error_stale');
        return;
      }
      const msg = err instanceof Error ? err.message : 'Failed to create WebRTC offer.';
      if (msg === 'Peer closed.') {
        this.cleanupPendingSlot(slotId, 'offer_closed');
        return;
      }
      const stats = peer.getDiagnostics?.().candidateStats ?? null;
      this.cleanupPendingSlot(slotId, 'offer_error');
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
      if (!silent) this.hooks.onFlash('error', msg, true);
      else this.hooks.onEmit();
    }
  }

  openAnswerScanner(): void {
    const slot = this.getActivePairingSlot();
    if (!slot) return;
    slot.step = 'scan_answer';
    this.hooks.onEmit();
  }

  backToOfferDisplay(): void {
    const slot = this.getActivePairingSlot();
    if (!slot) return;
    slot.step = 'show_offer';
    this.hooks.onEmit();
  }

  async acceptPairingAnswer(raw: string): Promise<string | null> {
    const slot = this.getActivePairingSlot();
    if (!slot) return 'No active pairing session.';
    if (this.acceptingSlotId === slot.slotId) {
      return 'Pairing answer is already being processed.';
    }

    const trimmed = raw.trim();
    const answerOfferTag = extractAnswerOfferTag(trimmed);
    const slotOfferTag = this.getSlotOfferTag(slot);
    if (answerOfferTag && slotOfferTag && answerOfferTag !== slotOfferTag) {
      const priorInfo = this.describeStaleOffer(answerOfferTag);
      return `That Answer QR belongs to ${priorInfo}, not active Join QR #${this.offerGeneration}. Have them scan Join QR #${this.offerGeneration} again.`;
    }

    const offerGen = this.offerGeneration;
    this.acceptingSlotId = slot.slotId;
    try {
      await slot.peer.acceptAnswerToken(trimmed);
      if (this.prepGuard.isDisposed() || !this.pendingSlots.has(slot.slotId)) {
        return null;
      }
      if (slotOfferTag) {
        this.usedOfferUfrags.set(slotOfferTag, {
          generation: offerGen,
          names: slot.preRegisteredNames ?? 'another player',
        });
      }
      if (this.activePairingSlotId === slot.slotId) {
        this.activePairingSlotId = null;
      }
      if (!slot.boundDeviceId) {
        slot.step = 'connecting';
        if (slot.timeoutId) clearTimeout(slot.timeoutId);
        slot.timeoutId = setTimeout(() => {
          if (!this.prepGuard.isDisposed() && this.pendingSlots.has(slot.slotId) && !slot.boundDeviceId) {
            const stats = slot.peer.getDiagnostics?.().candidateStats ?? null;
            this.cleanupPendingSlot(slot.slotId, 'unbound_timeout');
            recordDiagnosis(
              classifyConnectionFailure({
                webrtcSupported: true,
                stage: 'ice_timeout',
                candidateStats: stats,
                errorMessage: 'Pairing handshake timed out',
                now: this.deps.clock.now(),
              }),
            );
            this.hooks.onFlash(
              'error',
              'Live Wi-Fi handshake timed out. Try a Phone Hotspot or use Offline QR mode.',
              true,
            );
          }
        }, UNBOUND_HANDSHAKE_TIMEOUT_MS);
        this.hooks.onFlash('success', 'Pairing answer accepted — waiting for Live Wi-Fi channel...');
      }
      this.hooks.onEmit();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid pairing answer QR.';
    } finally {
      if (this.acceptingSlotId === slot.slotId) {
        this.acceptingSlotId = null;
      }
    }
  }

  cancelWebRtcPairing(): void {
    if (!this.activePairingSlotId) return;
    this.cleanupPendingSlot(this.activePairingSlotId, 'pairing_cancelled');
    this.hooks.onEmit();
  }

  cleanupPendingSlot(slotId: string, reason = 'cleanup'): void {
    const slot = this.pendingSlots.get(slotId);
    if (slot) {
      if (slot.timeoutId) clearTimeout(slot.timeoutId);
      this.pendingSlots.delete(slotId);
      slot.peer.close(false, reason);
    }
    if (this.activePairingSlotId === slotId) {
      this.activePairingSlotId = null;
    }
  }

  activate(): void {
    this.prepGuard.activate();
  }

  deactivate(): void {
    this.prepGuard.deactivate();
    this.clearNextOfferTimer();
    this.lobbyQrPreparing = false;
    for (const slot of this.pendingSlots.values()) {
      if (slot.timeoutId) clearTimeout(slot.timeoutId);
      slot.peer.close(false, 'host_deactivated');
    }
    this.pendingSlots.clear();
    this.activePairingSlotId = null;
    this.acceptingSlotId = null;
    this.usedOfferUfrags.clear();
    for (const peer of this.activePeers.values()) peer.close(false, 'host_deactivated');
    this.activePeers.clear();
  }
}
