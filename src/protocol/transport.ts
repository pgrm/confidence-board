export type PeerConnectionStatus =
  | 'idle'
  | 'gathering'
  | 'awaiting_peer'
  | 'connecting'
  | 'open'
  | 'disconnected'
  | 'failed'
  | 'closed';

/**
 * Extensible signaling abstraction.
 * v1 ships QrSignalingProvider (100% static, zero-server offline QR SDP exchange).
 * v2 (e.g., a lightweight hosted room-code relay) can implement this same
 * interface without touching the game engine or DataChannel transport.
 */
export interface SignalingProvider {
  readonly kind: 'qr' | 'relay';
  encodeOffer(desc: RTCSessionDescriptionInit): Promise<string>;
  decodeOffer(payload: string): Promise<RTCSessionDescriptionInit>;
  encodeAnswer(desc: RTCSessionDescriptionInit, offerUfrag?: string): Promise<string>;
  decodeAnswer(payload: string): Promise<RTCSessionDescriptionInit>;
}
