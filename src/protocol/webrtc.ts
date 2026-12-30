import type { ClientRpc, HostSnapshot } from '../engine/types';
import { utf8ByteLength } from './base64url';
import { logDiag, type CandidateStats } from './diagnostics';
import { isClientRpc, isHostSnapshot } from './qrCodec';
import { compressSdp, decompressSdp, inspectSdpCandidates } from './sdpCodec';
import type { PeerConnectionStatus, SignalingProvider } from './transport';

const DATA_CHANNEL_LABEL = 'confidence-rpc';
const ICE_GATHER_TIMEOUT_MS = 6000;
const MAX_MESSAGE_BYTES = 64 * 1024;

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

  async encodeAnswer(desc: RTCSessionDescriptionInit): Promise<string> {
    return compressSdp(desc);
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
  private readonly pc: RTCPeerConnection;
  private readonly signaling: SignalingProvider;
  private readonly callbacks: LocalWebRtcCallbacks;
  private readonly abortController = new AbortController();
  private dc: RTCDataChannel | null = null;
  private closed = false;
  private isOfferer = false;
  private lastStatus: PeerConnectionStatus = 'idle';
  private lastCandidateStats: CandidateStats | null = null;

  constructor(
    callbacks: LocalWebRtcCallbacks = {},
    signaling: SignalingProvider = new QrSignalingProvider(),
  ) {
    this.callbacks = callbacks;
    this.signaling = signaling;
    this.pc = new RTCPeerConnection({ iceServers: [] });
    logDiag('info', 'webrtc', 'peer:created');

    this.pc.onicegatheringstatechange = () => {
      if (this.closed) return;
      logDiag('info', 'webrtc', 'iceGatheringState', { state: this.pc.iceGatheringState });
    };

    this.pc.onsignalingstatechange = () => {
      if (this.closed) return;
      logDiag('info', 'webrtc', 'signalingState', { state: this.pc.signalingState });
    };

    this.pc.onicecandidateerror = (ev) => {
      if (this.closed) return;
      const errEv = ev as RTCPeerConnectionIceErrorEvent;
      logDiag('warn', 'webrtc', 'iceCandidateError', {
        errorCode: errEv.errorCode ?? null,
        errorText: errEv.errorText ?? null,
      });
    };

    this.pc.onconnectionstatechange = () => {
      if (this.closed) return;
      const st = this.pc.connectionState;
      logDiag(st === 'failed' ? 'warn' : 'info', 'webrtc', 'connectionState', { state: st });
      if (st === 'connected' && this.dc?.readyState === 'open') this.emitStatus('open');
      else if (st === 'connecting') this.emitStatus('connecting');
      else if (st === 'disconnected') this.emitStatus('disconnected');
      else if (st === 'failed') this.emitStatus('failed');
      else if (st === 'closed') this.emitStatus('closed');
    };

    this.pc.oniceconnectionstatechange = () => {
      if (this.closed) return;
      const st = this.pc.iceConnectionState;
      logDiag(st === 'failed' ? 'warn' : 'info', 'webrtc', 'iceConnectionState', { state: st });
      if (st === 'failed') this.emitStatus('failed');
      else if (st === 'disconnected') this.emitStatus('disconnected');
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
      logDiag('info', 'webrtc', 'datachannel:open', { label: channel.label });
      this.emitStatus('open');
    };
    channel.onclose = () => {
      if (this.closed || this.dc !== channel) return;
      logDiag('info', 'webrtc', 'datachannel:close', { label: channel.label });
      this.emitStatus('closed');
    };
    channel.onerror = () => {
      if (this.closed || this.dc !== channel) return;
      logDiag('warn', 'webrtc', 'datachannel:error', { label: channel.label });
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
        if (!isClientRpc(parsed) && !isHostSnapshot(parsed)) {
          this.callbacks.onWarning?.(new Error('Ignored unrecognized DataChannel message.'));
          return;
        }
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
    logDiag('info', 'webrtc', 'offer:start');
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
    const stats = inspectSdpCandidates(this.pc.localDescription.sdp ?? '');
    this.lastCandidateStats = stats;
    logDiag('info', 'webrtc', 'offer:ready', {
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
    logDiag('info', 'webrtc', 'answer:start');
    const offerDesc = await this.signaling.decodeOffer(offerToken);
    if (offerDesc.type !== 'offer') {
      throw new Error('Expected a Host Offer QR (got Answer).');
    }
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
      elapsedMs: Date.now() - t0,
      keptUdpHost: stats.keptUdpHost,
      ipv4Lan: stats.ipv4Lan,
      mdnsLocal: stats.mdnsLocal,
      loopbackFiltered: stats.loopbackFiltered,
      tcpFiltered: stats.tcpFiltered,
    });
    this.emitStatus('connecting');
    return this.signaling.encodeAnswer(this.pc.localDescription);
  }

  async acceptAnswerToken(answerToken: string): Promise<void> {
    if (this.closed) throw new Error('Peer closed.');
    if (!this.isOfferer) throw new Error('Only the Host offerer can accept an Answer QR.');
    logDiag('info', 'webrtc', 'acceptAnswer:start');
    const answerDesc = await this.signaling.decodeAnswer(answerToken);
    if (answerDesc.type !== 'answer') {
      throw new Error('Expected a Player Answer QR (got Offer).');
    }
    if (this.closed) throw new Error('Peer closed.');
    await this.pc.setRemoteDescription(answerDesc);
    if (this.closed) throw new Error('Peer closed.');
    logDiag('info', 'webrtc', 'acceptAnswer:applied');
    this.emitStatus('connecting');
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
  close(notify = false): void {
    if (this.closed) return;
    this.closed = true;
    this.abortController.abort();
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
