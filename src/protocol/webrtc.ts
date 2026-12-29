import type { ClientRpc, HostSnapshot } from '../engine/types';
import { compressSdp, decompressSdp } from './qrCodec';
import type { PeerConnectionStatus, SignalingProvider } from './transport';

const DATA_CHANNEL_LABEL = 'confidence-rpc';
const ICE_GATHER_TIMEOUT_MS = 4000;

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
  onError?: (err: Error) => void;
}

function waitForIceComplete(pc: RTCPeerConnection, timeoutMs = ICE_GATHER_TIMEOUT_MS): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onState);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

/**
 * Pure local Wi-Fi / hotspot WebRTC DataChannel peer (iceServers: []).
 * Works seamlessly offline without STUN/TURN once paired via SignalingProvider.
 */
export class LocalWebRtcPeer {
  private readonly pc: RTCPeerConnection;
  private readonly signaling: SignalingProvider;
  private readonly callbacks: LocalWebRtcCallbacks;
  private dc: RTCDataChannel | null = null;
  private closed = false;

  constructor(
    callbacks: LocalWebRtcCallbacks = {},
    signaling: SignalingProvider = new QrSignalingProvider(),
  ) {
    this.callbacks = callbacks;
    this.signaling = signaling;
    this.pc = new RTCPeerConnection({ iceServers: [] });

    this.pc.onconnectionstatechange = () => {
      if (this.closed) return;
      const st = this.pc.connectionState;
      if (st === 'connected') this.callbacks.onStatus?.('open');
      else if (st === 'connecting') this.callbacks.onStatus?.('connecting');
      else if (st === 'disconnected') this.callbacks.onStatus?.('disconnected');
      else if (st === 'failed') this.callbacks.onStatus?.('failed');
      else if (st === 'closed') this.callbacks.onStatus?.('closed');
    };

    this.pc.oniceconnectionstatechange = () => {
      if (this.closed) return;
      if (this.pc.iceConnectionState === 'failed') {
        this.callbacks.onStatus?.('failed');
      }
    };

    this.pc.ondatachannel = (event) => {
      this.attachDataChannel(event.channel);
    };
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    this.dc = channel;
    channel.onopen = () => {
      if (!this.closed) this.callbacks.onStatus?.('open');
    };
    channel.onclose = () => {
      if (!this.closed) this.callbacks.onStatus?.('closed');
    };
    channel.onerror = () => {
      if (!this.closed) {
        this.callbacks.onError?.(new Error('WebRTC DataChannel error.'));
        this.callbacks.onStatus?.('failed');
      }
    };
    channel.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as ClientRpc | HostSnapshot;
        this.callbacks.onMessage?.(parsed);
      } catch (err) {
        this.callbacks.onError?.(err instanceof Error ? err : new Error('Bad DataChannel message.'));
      }
    };
  }

  /**
   * Step 1 (Host): create DataChannel offer and return compact pairing string.
   */
  async createOfferToken(): Promise<string> {
    this.callbacks.onStatus?.('gathering');
    const channel = this.pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
    this.attachDataChannel(channel);

    const offer = await this.pc.createOffer();
    if (this.closed) throw new Error('Peer closed.');
    await this.pc.setLocalDescription(offer);
    if (this.closed) throw new Error('Peer closed.');
    await waitForIceComplete(this.pc);
    if (this.closed) throw new Error('Peer closed.');

    if (!this.pc.localDescription) {
      throw new Error('Failed to gather local WebRTC offer.');
    }
    this.callbacks.onStatus?.('awaiting_peer');
    return this.signaling.encodeOffer(this.pc.localDescription);
  }

  /**
   * Step 2 (Player): accept Host offer string, create answer pairing string.
   */
  async acceptOfferAndCreateAnswer(offerToken: string): Promise<string> {
    this.callbacks.onStatus?.('gathering');
    const offerDesc = await this.signaling.decodeOffer(offerToken);
    if (this.closed) throw new Error('Peer closed.');
    await this.pc.setRemoteDescription(offerDesc);
    if (this.closed) throw new Error('Peer closed.');

    const answer = await this.pc.createAnswer();
    if (this.closed) throw new Error('Peer closed.');
    await this.pc.setLocalDescription(answer);
    if (this.closed) throw new Error('Peer closed.');
    await waitForIceComplete(this.pc);
    if (this.closed) throw new Error('Peer closed.');

    if (!this.pc.localDescription) {
      throw new Error('Failed to gather local WebRTC answer.');
    }
    this.callbacks.onStatus?.('connecting');
    return this.signaling.encodeAnswer(this.pc.localDescription);
  }

  /**
   * Step 3 (Host): accept Player answer string to complete connection.
   */
  async acceptAnswerToken(answerToken: string): Promise<void> {
    this.callbacks.onStatus?.('connecting');
    const answerDesc = await this.signaling.decodeAnswer(answerToken);
    await this.pc.setRemoteDescription(answerDesc);
  }

  get isOpen(): boolean {
    return !this.closed && this.dc?.readyState === 'open';
  }

  send(msg: ClientRpc | HostSnapshot): boolean {
    if (!this.isOpen || !this.dc) return false;
    this.dc.send(JSON.stringify(msg));
    return true;
  }

  close(): void {
    this.closed = true;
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
    this.callbacks.onStatus?.('closed');
  }
}

export function isWebRtcSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.RTCPeerConnection === 'function';
}
