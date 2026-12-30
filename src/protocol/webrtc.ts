import type { ClientRpc, HostSnapshot } from '../engine/types';
import { utf8ByteLength } from './base64url';
import { logDiag, type CandidateStats } from './diagnostics';
import { isClientRpc, isHostSnapshot } from './qrCodec';
import { compressSdp, decompressSdp, extractSdpUfrag, inspectSdpCandidates } from './sdpCodec';
import type { PeerConnectionStatus, SignalingProvider } from './transport';

const DATA_CHANNEL_LABEL = 'confidence-rpc';
const ICE_GATHER_TIMEOUT_MS = 6000;
const DISCONNECT_GRACE_MS = 4000;
const HEARTBEAT_INTERVAL_MS = 5000;
const MAX_MESSAGE_BYTES = 64 * 1024;
const PING_PAYLOAD = JSON.stringify({ v: 1, type: 'PING' });
const PONG_PAYLOAD = JSON.stringify({ v: 1, type: 'PONG' });
let nextPeerId = 1;

export interface LocalWebRtcOptions {
  disconnectGraceMs?: number;
  heartbeatIntervalMs?: number;
}

/**
 * Offline zero-server signaling provider using compressed W1: QR payloads.
 */
export class QrSignalingProvider implements SignalingProvider {
  readonly kind = 'qr' as const;

  async encodeOffer(desc: RTCSessionDescriptionInit): Promise<string> {
    return compressSdp(desc);
  }

  async decodeOffer(payload: string): Promise<RTCSessionDescriptionInit> {
    return decompressSdp(payload);
  }

  async encodeAnswer(desc: RTCSessionDescriptionInit, offerUfrag?: string): Promise<string> {
    return compressSdp(desc, offerUfrag);
  }

  async decodeAnswer(payload: string): Promise<RTCSessionDescriptionInit> {
    return decompressSdp(payload);
  }
}

export interface LocalWebRtcCallbacks {
  onStatus?: (status: PeerConnectionStatus) => void;
  onMessage?: (msg: ClientRpc | HostSnapshot) => void;
  onWarning?: (err: Error) => void;
  onError?: (err: Error) => void;
}

function waitForIceComplete(
  pc: RTCPeerConnection,
  signal: AbortSignal,
  timeoutMs = ICE_GATHER_TIMEOUT_MS,
): Promise<void> {
  if (pc.iceGatheringState === 'complete' || signal.aborted) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCandidate);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCandidate = (ev: RTCPeerConnectionIceEvent) => {
      if (ev.candidate === null) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCandidate);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Pure local Wi-Fi / hotspot WebRTC DataChannel peer (iceServers: []).
 * Deduplicates status transitions, aborts ICE gathering cleanly on close(),
 * validates channel labels/SDP types/payload shapes, and catches send() errors.
 */
export class LocalWebRtcPeer {
  private readonly peerId: string;
  private readonly pc: RTCPeerConnection;
  private readonly signaling: SignalingProvider;
  private readonly callbacks: LocalWebRtcCallbacks;
  private readonly abortController = new AbortController();
  private readonly disconnectGraceMs: number;
  private readonly heartbeatIntervalMs: number;
  private dc: RTCDataChannel | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly visibilityHandler: (() => void) | null = null;
  private closed = false;
  private isOfferer = false;
  private localOfferUfrag: string | null = null;
  private lastStatus: PeerConnectionStatus = 'idle';
  private lastCandidateStats: CandidateStats | null = null;

  constructor(
    callbacks: LocalWebRtcCallbacks = {},
    signaling: SignalingProvider = new QrSignalingProvider(),
    options: LocalWebRtcOptions = {},
  ) {
    this.peerId = `p${nextPeerId++}`;
    this.callbacks = callbacks;
    this.signaling = signaling;
    this.disconnectGraceMs = options.disconnectGraceMs ?? DISCONNECT_GRACE_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.pc = new RTCPeerConnection({ iceServers: [] });
    logDiag('info', 'webrtc', 'peer:created', { peerId: this.peerId });

    this.pc.onicegatheringstatechange = () => {
      if (this.closed) return;
      logDiag('info', 'webrtc', 'iceGatheringState', {
        peerId: this.peerId,
        state: this.pc.iceGatheringState,
      });
    };

    this.pc.onsignalingstatechange = () => {
      if (this.closed) return;
      logDiag('info', 'webrtc', 'signalingState', {
        peerId: this.peerId,
        state: this.pc.signalingState,
      });
    };

    this.pc.onicecandidateerror = (ev) => {
      if (this.closed) return;
      const errEv = ev as RTCPeerConnectionIceErrorEvent;
      logDiag('warn', 'webrtc', 'iceCandidateError', {
        peerId: this.peerId,
        errorCode: errEv.errorCode ?? null,
        errorText: errEv.errorText ?? null,
      });
    };

    this.pc.onconnectionstatechange = () => {
      if (this.closed) return;
      const st = this.pc.connectionState;
      logDiag(st === 'failed' ? 'warn' : 'info', 'webrtc', 'connectionState', {
        peerId: this.peerId,
        state: st,
      });
      if (st === 'connected' && this.dc?.readyState === 'open') {
        this.clearDisconnectTimer();
        this.emitStatus('open');
      } else if (st === 'connecting') {
        this.emitStatus('connecting');
      } else if (st === 'disconnected') {
        this.handleTransientDisconnect();
      } else if (st === 'failed') {
        this.clearDisconnectTimer();
        this.emitStatus('failed');
      } else if (st === 'closed') {
        this.clearDisconnectTimer();
        this.stopHeartbeat();
        this.emitStatus('closed');
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      if (this.closed) return;
      const st = this.pc.iceConnectionState;
      logDiag(st === 'failed' ? 'warn' : 'info', 'webrtc', 'iceConnectionState', {
        peerId: this.peerId,
        state: st,
      });
      if ((st === 'connected' || st === 'completed') && this.dc?.readyState === 'open') {
        this.clearDisconnectTimer();
        this.emitStatus('open');
      } else if (st === 'failed') {
        this.clearDisconnectTimer();
        this.emitStatus('failed');
      } else if (st === 'disconnected') {
        this.handleTransientDisconnect();
      } else if (st === 'closed') {
        this.clearDisconnectTimer();
        this.stopHeartbeat();
        this.emitStatus('closed');
      }
    };

    this.pc.ondatachannel = (event) => {
      if (this.closed || this.isOfferer || event.channel.label !== DATA_CHANNEL_LABEL) {
        try {
          event.channel.close();
        } catch {
          // ignore
        }
        return;
      }
      if (this.dc) {
        const old = this.dc;
        this.dc = null;
        try {
          old.close();
        } catch {
          // ignore
        }
      }
      this.attachDataChannel(event.channel);
    };

    if (typeof document !== 'undefined') {
      this.visibilityHandler = () => {
        if (this.closed) return;
        const iceState = this.pc.iceConnectionState;
        const dcState = this.dc?.readyState ?? 'none';
        if (document.visibilityState === 'hidden') {
          logDiag('info', 'webrtc', 'page:hidden', {
            peerId: this.peerId,
            iceState,
            dcState,
          });
          return;
        }
        logDiag('info', 'webrtc', 'page:visible', {
          peerId: this.peerId,
          iceState,
          dcState,
        });
        if (this.dc?.readyState === 'open') {
          try {
            this.dc.send(PING_PAYLOAD);
          } catch {
            this.clearDisconnectTimer();
            this.stopHeartbeat();
            this.emitStatus('disconnected');
            return;
          }
        }
        if (iceState === 'failed') {
          this.clearDisconnectTimer();
          this.emitStatus('failed');
        } else if (iceState === 'disconnected') {
          this.handleTransientDisconnect();
        } else if (this.dc && this.dc.readyState !== 'open' && this.lastStatus === 'open') {
          this.clearDisconnectTimer();
          this.stopHeartbeat();
          this.emitStatus('closed');
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private onInboundActivity(): void {
    this.clearDisconnectTimer();
    if (this.lastStatus === 'disconnected' && this.dc?.readyState === 'open') {
      this.emitStatus('open');
    }
    if (
      this.dc?.readyState === 'open' &&
      (this.pc.iceConnectionState === 'disconnected' ||
        this.pc.connectionState === 'disconnected')
    ) {
      const silenceMs = this.heartbeatIntervalMs + this.disconnectGraceMs;
      if (silenceMs > 0) {
        this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = null;
          if (this.closed) return;
          if (
            this.pc.iceConnectionState === 'disconnected' ||
            this.pc.connectionState === 'disconnected'
          ) {
            this.emitStatus('disconnected');
          }
        }, silenceMs);
      }
    }
  }

  private handleTransientDisconnect(): void {
    // When DataChannel is open, wait out brief mobile ICE blips before declaring disconnected
    if (this.dc?.readyState !== 'open' || this.disconnectGraceMs <= 0) {
      this.clearDisconnectTimer();
      this.emitStatus('disconnected');
      return;
    }
    if (this.disconnectTimer) return;
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      if (this.closed) return;
      if (
        this.pc.iceConnectionState === 'disconnected' ||
        this.pc.connectionState === 'disconnected'
      ) {
        this.emitStatus('disconnected');
      }
    }, this.disconnectGraceMs);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.isOpen || !this.dc) return;
      try {
        this.dc.send(PING_PAYLOAD);
      } catch {
        // ignore transient send errors; ICE/connection state handlers handle real drops
      }
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private emitStatus(status: PeerConnectionStatus): void {
    if (this.closed && status !== 'closed') return;
    if (this.lastStatus === status) return;
    this.lastStatus = status;
    this.callbacks.onStatus?.(status);
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    this.dc = channel;
    channel.onopen = () => {
      if (this.closed || this.dc !== channel) return;
      this.clearDisconnectTimer();
      this.startHeartbeat();
      logDiag('info', 'webrtc', 'datachannel:open', {
        peerId: this.peerId,
        label: channel.label,
      });
      this.emitStatus('open');
    };
    channel.onclose = () => {
      if (this.closed || this.dc !== channel) return;
      this.clearDisconnectTimer();
      this.stopHeartbeat();
      logDiag('info', 'webrtc', 'datachannel:close', {
        peerId: this.peerId,
        label: channel.label,
      });
      this.emitStatus('closed');
    };
    channel.onerror = () => {
      if (this.closed || this.dc !== channel) return;
      this.clearDisconnectTimer();
      this.stopHeartbeat();
      logDiag('warn', 'webrtc', 'datachannel:error', {
        peerId: this.peerId,
        label: channel.label,
      });
      this.callbacks.onError?.(new Error('WebRTC DataChannel error.'));
      this.emitStatus('failed');
    };
    channel.onmessage = (ev) => {
      if (this.closed || this.dc !== channel) return;
      if (typeof ev.data !== 'string' || utf8ByteLength(ev.data) > MAX_MESSAGE_BYTES) {
        this.callbacks.onWarning?.(new Error('Ignored invalid or oversized DataChannel frame.'));
        return;
      }
      try {
        const parsed: unknown = JSON.parse(ev.data);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const ctrl = parsed as { v?: unknown; type?: unknown };
          if (ctrl.v === 1 && ctrl.type === 'PING') {
            this.onInboundActivity();
            try {
              if (channel.readyState === 'open') channel.send(PONG_PAYLOAD);
            } catch {
              // ignore
            }
            return;
          }
          if (ctrl.v === 1 && ctrl.type === 'PONG') {
            this.onInboundActivity();
            return;
          }
        }
        if (!isClientRpc(parsed) && !isHostSnapshot(parsed)) {
          this.callbacks.onWarning?.(new Error('Ignored unrecognized DataChannel message.'));
          return;
        }
        this.onInboundActivity();
        this.callbacks.onMessage?.(parsed);
      } catch (err) {
        this.callbacks.onWarning?.(
          err instanceof Error ? err : new Error('Bad DataChannel message.'),
        );
      }
    };
  }

  async createOfferToken(): Promise<string> {
    if (this.closed) throw new Error('Peer closed.');
    const t0 = Date.now();
    this.isOfferer = true;
    this.emitStatus('gathering');
    logDiag('info', 'webrtc', 'offer:start', { peerId: this.peerId });
    const channel = this.pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
    this.attachDataChannel(channel);

    const offer = await this.pc.createOffer();
    if (this.closed) throw new Error('Peer closed.');
    await this.pc.setLocalDescription(offer);
    if (this.closed) throw new Error('Peer closed.');
    await waitForIceComplete(this.pc, this.abortController.signal);
    if (this.closed) throw new Error('Peer closed.');

    if (!this.pc.localDescription) {
      throw new Error('Failed to gather local WebRTC offer.');
    }
    this.localOfferUfrag = extractSdpUfrag(this.pc.localDescription.sdp ?? '');
    const stats = inspectSdpCandidates(this.pc.localDescription.sdp ?? '');
    this.lastCandidateStats = stats;
    logDiag('info', 'webrtc', 'offer:ready', {
      peerId: this.peerId,
      elapsedMs: Date.now() - t0,
      keptUdpHost: stats.keptUdpHost,
      ipv4Lan: stats.ipv4Lan,
      mdnsLocal: stats.mdnsLocal,
      loopbackFiltered: stats.loopbackFiltered,
      tcpFiltered: stats.tcpFiltered,
    });
    this.emitStatus('awaiting_peer');
    return this.signaling.encodeOffer(this.pc.localDescription);
  }

  async acceptOfferAndCreateAnswer(offerToken: string): Promise<string> {
    if (this.closed) throw new Error('Peer closed.');
    const t0 = Date.now();
    this.emitStatus('gathering');
    logDiag('info', 'webrtc', 'answer:start', { peerId: this.peerId });
    const offerDesc = await this.signaling.decodeOffer(offerToken);
    if (offerDesc.type !== 'offer') {
      throw new Error('Expected a Host Offer QR (got Answer).');
    }
    const offerUfrag = extractSdpUfrag(offerDesc.sdp ?? '') ?? undefined;
    if (this.closed) throw new Error('Peer closed.');
    await this.pc.setRemoteDescription(offerDesc);
    if (this.closed) throw new Error('Peer closed.');

    const answer = await this.pc.createAnswer();
    if (this.closed) throw new Error('Peer closed.');
    await this.pc.setLocalDescription(answer);
    if (this.closed) throw new Error('Peer closed.');
    await waitForIceComplete(this.pc, this.abortController.signal);
    if (this.closed) throw new Error('Peer closed.');

    if (!this.pc.localDescription) {
      throw new Error('Failed to gather local WebRTC answer.');
    }
    const stats = inspectSdpCandidates(this.pc.localDescription.sdp ?? '');
    this.lastCandidateStats = stats;
    logDiag('info', 'webrtc', 'answer:ready', {
      peerId: this.peerId,
      elapsedMs: Date.now() - t0,
      keptUdpHost: stats.keptUdpHost,
      ipv4Lan: stats.ipv4Lan,
      mdnsLocal: stats.mdnsLocal,
      loopbackFiltered: stats.loopbackFiltered,
      tcpFiltered: stats.tcpFiltered,
    });
    this.emitStatus('connecting');
    return this.signaling.encodeAnswer(this.pc.localDescription, offerUfrag);
  }

  async acceptAnswerToken(answerToken: string): Promise<void> {
    if (this.closed) throw new Error('Peer closed.');
    if (!this.isOfferer) throw new Error('Only the Host offerer can accept an Answer QR.');
    logDiag('info', 'webrtc', 'acceptAnswer:start', { peerId: this.peerId });
    const answerDesc = await this.signaling.decodeAnswer(answerToken);
    if (answerDesc.type !== 'answer') {
      throw new Error('Expected a Player Answer QR (got Offer).');
    }
    if (this.closed) throw new Error('Peer closed.');
    await this.pc.setRemoteDescription(answerDesc);
    if (this.closed) throw new Error('Peer closed.');
    const remoteStats = inspectSdpCandidates(answerDesc.sdp ?? '');
    logDiag('info', 'webrtc', 'acceptAnswer:applied', {
      peerId: this.peerId,
      remoteKeptUdpHost: remoteStats.keptUdpHost,
      remoteIpv4Lan: remoteStats.ipv4Lan,
      remoteMdnsLocal: remoteStats.mdnsLocal,
      remoteIpv4Other: remoteStats.ipv4Other,
      remoteIpv6Global: remoteStats.ipv6Global,
    });
    this.emitStatus('connecting');
  }

  getOfferUfrag(): string | null {
    return this.localOfferUfrag;
  }

  getDiagnostics(): {
    candidateStats: CandidateStats | null;
    iceState: string;
    connectionState: string;
  } {
    return {
      candidateStats: this.lastCandidateStats,
      iceState: this.pc.iceConnectionState ?? 'unknown',
      connectionState: this.pc.connectionState ?? 'unknown',
    };
  }

  get isOpen(): boolean {
    return !this.closed && this.dc?.readyState === 'open';
  }

  send(msg: ClientRpc | HostSnapshot): boolean {
    if (!this.isOpen || !this.dc) return false;
    try {
      const serialized = JSON.stringify(msg);
      if (utf8ByteLength(serialized) > MAX_MESSAGE_BYTES) return false;
      this.dc.send(serialized);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Closes the peer connection and aborts any pending ICE wait.
   * Intentional close is silent by default so React unmount cleanup doesn't flash errors.
   */
  close(notify = false, reason = 'manual'): void {
    if (this.closed) return;
    this.closed = true;
    this.clearDisconnectTimer();
    this.stopHeartbeat();
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
    }
    this.abortController.abort();
    logDiag('info', 'webrtc', 'peer:closed', { peerId: this.peerId, reason });
    try {
      this.dc?.close();
    } catch {
      // ignore
    }
    try {
      this.pc.close();
    } catch {
      // ignore
    }
    if (notify) this.emitStatus('closed');
    else this.lastStatus = 'closed';
  }
}

export function isWebRtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.RTCPeerConnection === 'function';
}
