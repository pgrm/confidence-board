import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialRoom, buildHostSnapshot } from '../src/engine/reducer';
import { compressSdp } from '../src/protocol/qrCodec';
import { extractAnswerOfferTag } from '../src/protocol/sdpCodec';
import { LocalWebRtcPeer, isWebRtcSupported } from '../src/protocol/webrtc';

const SAMPLE_FP = 'AA:'.repeat(31) + 'AA';
const SAMPLE_OFFER_SDP = [
  'v=0',
  'a=ice-ufrag:AbCd',
  'a=ice-pwd:1234567890abcdefghijklmn',
  `a=fingerprint:sha-256 ${SAMPLE_FP}`,
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
].join('\r\n');
const SAMPLE_ANSWER_SDP = [
  'v=0',
  'a=ice-ufrag:EfGh',
  'a=ice-pwd:abcdefghijklmn1234567890',
  `a=fingerprint:sha-256 ${SAMPLE_FP}`,
  'a=setup:active',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=candidate:2 1 udp 2122260223 192.168.1.99 54322 typ host',
].join('\r\n');

class MockDataChannel {
  label: string;
  readyState: RTCDataChannelState = 'connecting';
  closed = false;
  throwOnSend = false;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(label: string) {
    this.label = label;
  }

  send(data: string): void {
    if (this.throwOnSend) throw new Error('send failed');
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 'closed';
  }
}

class MockRTCPeerConnection {
  static instances: MockRTCPeerConnection[] = [];
  iceGatheringState: RTCIceGatheringState = 'gathering';
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  channels: MockDataChannel[] = [];
  closed = false;
  private listeners = new Map<string, Set<EventListener>>();

  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: { channel: MockDataChannel }) => void) | null = null;

  constructor() {
    MockRTCPeerConnection.instances.push(this);
  }

  addEventListener(type: string, fn: EventListener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: EventListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event as Event);
    }
  }

  createDataChannel(label: string): MockDataChannel {
    const ch = new MockDataChannel(label);
    this.channels.push(ch);
    return ch;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: SAMPLE_OFFER_SDP };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: SAMPLE_ANSWER_SDP };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

const origRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;

function installMockRtc(): void {
  MockRTCPeerConnection.instances = [];
  (globalThis as { RTCPeerConnection: unknown }).RTCPeerConnection = MockRTCPeerConnection;
}

afterEach(() => {
  if (origRtc === undefined) {
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  } else {
    (globalThis as { RTCPeerConnection: unknown }).RTCPeerConnection = origRtc;
  }
});

describe('LocalWebRtcPeer direct lifecycle tests', () => {
  it('completes offer gathering on icecandidate(null) and deduplicates open status', async () => {
    installMockRtc();
    expect(isWebRtcSupported()).toBe(true);

    const statuses: string[] = [];
    const peer = new LocalWebRtcPeer({ onStatus: (s) => statuses.push(s) });
    const pc = MockRTCPeerConnection.instances[0]!;

    const offerPromise = peer.createOfferToken();
    await Promise.resolve();
    await Promise.resolve();
    pc.dispatch('icecandidate', { candidate: null });

    const token = await offerPromise;
    expect(token.startsWith('W1:')).toBe(true);

    const ch = pc.channels[0]!;
    ch.readyState = 'open';
    ch.onopen?.();
    pc.connectionState = 'connected';
    pc.onconnectionstatechange?.();
    expect(statuses.filter((s) => s === 'open')).toHaveLength(1);
    peer.close();
  });

  it('aborts ICE gathering immediately on close() and suppresses closed callback unless notify=true', async () => {
    installMockRtc();
    const onStatus = vi.fn();
    const peer = new LocalWebRtcPeer({ onStatus });

    const offerPromise = peer.createOfferToken();
    await Promise.resolve();
    await Promise.resolve();
    peer.close(); // silent default

    await expect(offerPromise).rejects.toThrow('Peer closed.');
    expect(onStatus).not.toHaveBeenCalledWith('closed');

    const onStatus2 = vi.fn();
    const peer2 = new LocalWebRtcPeer({ onStatus: onStatus2 });
    peer2.close(true);
    expect(onStatus2).toHaveBeenCalledWith('closed');
  });

  it('rejects wrong SDP roles and non-offerer acceptAnswerToken calls', async () => {
    installMockRtc();
    const offerToken = compressSdp({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    const answerToken = compressSdp({ type: 'answer', sdp: SAMPLE_ANSWER_SDP });

    const host = new LocalWebRtcPeer();
    await expect(host.acceptAnswerToken(answerToken)).rejects.toThrow(/Only the Host offerer/);

    const player = new LocalWebRtcPeer();
    await expect(player.acceptOfferAndCreateAnswer(answerToken)).rejects.toThrow(/Host Offer QR/);

    const pc = MockRTCPeerConnection.instances[0]!;
    const offerPromise = host.createOfferToken();
    await Promise.resolve();
    await Promise.resolve();
    pc.dispatch('icecandidate', { candidate: null });
    await offerPromise;
    await expect(host.acceptAnswerToken(offerToken)).rejects.toThrow(/Player Answer QR/);

    host.close();
    player.close();
  });

  it('rejects unexpected offerer channels, mismatched labels, and isolates replaced channel close events', () => {
    installMockRtc();
    const statuses: string[] = [];
    const peer = new LocalWebRtcPeer({ onStatus: (s) => statuses.push(s) });
    const pc = MockRTCPeerConnection.instances[0]!;

    const badLabel = new MockDataChannel('other');
    pc.ondatachannel?.({ channel: badLabel });
    expect(badLabel.closed).toBe(true);

    const ch1 = new MockDataChannel('confidence-rpc');
    ch1.readyState = 'open';
    pc.ondatachannel?.({ channel: ch1 });
    ch1.onopen?.();
    expect(peer.isOpen).toBe(true);

    const ch2 = new MockDataChannel('confidence-rpc');
    ch2.readyState = 'open';
    pc.ondatachannel?.({ channel: ch2 });
    // Firing stale close on replaced ch1 must NOT emit 'closed' for the peer
    ch1.onclose?.();
    expect(statuses).not.toContain('closed');
    expect(peer.isOpen).toBe(true);
    peer.close();
  });

  it('warns (non-fatal) on invalid/oversized frames and returns false when dc.send throws', () => {
    installMockRtc();
    const onWarning = vi.fn();
    const onError = vi.fn();
    const onMessage = vi.fn();
    const peer = new LocalWebRtcPeer({ onWarning, onError, onMessage });
    const pc = MockRTCPeerConnection.instances[0]!;

    const ch = new MockDataChannel('confidence-rpc');
    ch.readyState = 'open';
    pc.ondatachannel?.({ channel: ch });

    ch.onmessage?.({ data: new ArrayBuffer(8) });
    ch.onmessage?.({ data: 'x'.repeat(70000) });
    ch.onmessage?.({ data: '{bad json' });
    ch.onmessage?.({ data: JSON.stringify({ v: 1, roomId: 'ABC123', players: [] }) }); // shallow invalid snapshot

    expect(onWarning).toHaveBeenCalledTimes(4);
    expect(onError).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();

    const snap = buildHostSnapshot(createInitialRoom('Alice'));
    expect(peer.send(snap)).toBe(true);

    ch.throwOnSend = true;
    expect(peer.send(snap)).toBe(false);
    peer.close();
  });

  it('absorbs transient ICE disconnects within grace window, recovers on PONG/reconnect, and handles PING/PONG heartbeats', () => {
    vi.useFakeTimers();
    try {
      installMockRtc();
      const statuses: string[] = [];
      const onMessage = vi.fn();
      const onWarning = vi.fn();
      const peer = new LocalWebRtcPeer(
        {
          onStatus: (s) => statuses.push(s),
          onMessage,
          onWarning,
        },
        undefined,
        { disconnectGraceMs: 4000, heartbeatIntervalMs: 5000 },
      );
      const pc = MockRTCPeerConnection.instances[0]!;
      const ch = new MockDataChannel('confidence-rpc');
      ch.readyState = 'open';
      pc.ondatachannel?.({ channel: ch });
      ch.onopen?.();
      expect(statuses).toEqual(['open']);

      // Heartbeat sends PING every 5s
      vi.advanceTimersByTime(5000);
      expect(ch.sent.some((s) => JSON.parse(s).type === 'PING')).toBe(true);

      // Incoming PING replies PONG silently (no onMessage / onWarning)
      const prevSent = ch.sent.length;
      ch.onmessage?.({ data: JSON.stringify({ v: 1, type: 'PING' }) });
      expect(JSON.parse(ch.sent[prevSent]!)).toEqual({ v: 1, type: 'PONG' });
      expect(onMessage).not.toHaveBeenCalled();
      expect(onWarning).not.toHaveBeenCalled();

      // Transient ICE blip recovering within 4s NEVER emits disconnected
      pc.iceConnectionState = 'disconnected';
      pc.oniceconnectionstatechange?.();
      vi.advanceTimersByTime(2500);
      expect(statuses).not.toContain('disconnected');
      pc.iceConnectionState = 'connected';
      pc.oniceconnectionstatechange?.();
      vi.advanceTimersByTime(3000);
      expect(statuses).not.toContain('disconnected');

      // Second disconnect gets a fresh 4s grace window (timer was reset on reconnect)
      pc.iceConnectionState = 'disconnected';
      pc.oniceconnectionstatechange?.();
      vi.advanceTimersByTime(3000);
      expect(statuses).not.toContain('disconnected');
      vi.advanceTimersByTime(1000);
      expect(statuses).toContain('disconnected');
      ch.onmessage?.({ data: JSON.stringify({ v: 1, type: 'PONG' }) });
      expect(statuses[statuses.length - 1]).toBe('open');

      // disconnected -> failed cancels pending grace timer (never emits disconnected afterward)
      const countBeforeFail = statuses.length;
      pc.iceConnectionState = 'disconnected';
      pc.oniceconnectionstatechange?.();
      vi.advanceTimersByTime(1000);
      pc.iceConnectionState = 'failed';
      pc.oniceconnectionstatechange?.();
      vi.advanceTimersByTime(5000);
      expect(statuses.slice(countBeforeFail)).toEqual(['failed']);

      // ICE closed emits closed and stops heartbeat timer
      const countAtIceClose = ch.sent.length;
      pc.iceConnectionState = 'closed';
      pc.oniceconnectionstatechange?.();
      expect(statuses[statuses.length - 1]).toBe('closed');
      vi.advanceTimersByTime(15000);
      expect(ch.sent.length).toBe(countAtIceClose);

      peer.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('probes with PING on visibility restore and clears stale open state if DataChannel closed while locked', () => {
    installMockRtc();
    const statuses: string[] = [];
    const peer = new LocalWebRtcPeer({
      onStatus: (s) => statuses.push(s),
    });
    const pc = MockRTCPeerConnection.instances[0]!;
    const ch = new MockDataChannel('confidence-rpc');
    ch.readyState = 'open';
    pc.ondatachannel?.({ channel: ch });
    ch.onopen?.();
    expect(statuses).toEqual(['open']);

    const sentBefore = ch.sent.length;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(ch.sent.length).toBe(sentBefore + 1);
    expect(JSON.parse(ch.sent[sentBefore]!)).toEqual({ v: 1, type: 'PING' });

    // If DataChannel died silently while phone was locked, unlock clears stale open immediately
    ch.readyState = 'closed';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(statuses[statuses.length - 1]).toBe('closed');
    peer.close();
  });

  it('restarts silence timer (heartbeat + grace) on PING/PONG/app frames while native state is disconnected', () => {
    vi.useFakeTimers();
    try {
      installMockRtc();
      const statuses: string[] = [];
      const peer = new LocalWebRtcPeer(
        { onStatus: (s) => statuses.push(s) },
        undefined,
        { disconnectGraceMs: 4000, heartbeatIntervalMs: 5000 },
      );
      const pc = MockRTCPeerConnection.instances[0]!;
      const ch = new MockDataChannel('confidence-rpc');
      ch.readyState = 'open';
      pc.ondatachannel?.({ channel: ch });
      ch.onopen?.();
      expect(statuses).toEqual(['open']);

      const snap = JSON.stringify(buildHostSnapshot(createInitialRoom('Alice')));
      const cases = [
        JSON.stringify({ v: 1, type: 'PING' }),
        JSON.stringify({ v: 1, type: 'PONG' }),
        snap,
      ];

      for (const payload of cases) {
        pc.iceConnectionState = 'disconnected';
        pc.oniceconnectionstatechange?.();
        vi.advanceTimersByTime(1000);
        // Frame arrives while still disconnected -> resets timer to 5000 + 4000 = 9000ms
        ch.onmessage?.({ data: payload });
        // Stays open across a full 5000ms heartbeat interval (no flapping)
        vi.advanceTimersByTime(5000);
        expect(statuses[statuses.length - 1]).toBe('open');
        // Silence exceeding 9000ms transitions to disconnected
        vi.advanceTimersByTime(4000);
        expect(statuses[statuses.length - 1]).toBe('disconnected');
        // Recover for next frame type check
        pc.iceConnectionState = 'connected';
        pc.oniceconnectionstatechange?.();
        expect(statuses[statuses.length - 1]).toBe('open');
      }

      // Native failed event still propagates immediately during the silence window
      pc.iceConnectionState = 'disconnected';
      pc.oniceconnectionstatechange?.();
      ch.onmessage?.({ data: JSON.stringify({ v: 1, type: 'PONG' }) });
      pc.iceConnectionState = 'failed';
      pc.oniceconnectionstatechange?.();
      expect(statuses[statuses.length - 1]).toBe('failed');

      peer.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stores getOfferUfrag on offerer and echoes ou tag in acceptOfferAndCreateAnswer', async () => {
    installMockRtc();
    const offerPeer = new LocalWebRtcPeer();
    const answerPeer = new LocalWebRtcPeer();
    try {
      const offerPc = MockRTCPeerConnection.instances[0]!;
      const answerPc = MockRTCPeerConnection.instances[1]!;

      const offerPromise = offerPeer.createOfferToken();
      await Promise.resolve();
      await Promise.resolve();
      offerPc.dispatch('icecandidate', { candidate: null });
      const offerToken = await offerPromise;
      expect(offerPeer.getOfferUfrag()).toBe('AbCd');

      const answerPromise = answerPeer.acceptOfferAndCreateAnswer(offerToken);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      answerPc.dispatch('icecandidate', { candidate: null });
      const answerToken = await answerPromise;
      expect(extractAnswerOfferTag(answerToken)).toBe('AbCd');
    } finally {
      offerPeer.close();
      answerPeer.close();
    }
  });

  it('handles visibilitychange send throw, failed ICE, and disconnected ICE with closed channel', () => {
    installMockRtc();
    const origVisDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const statuses: string[] = [];
    const peer = new LocalWebRtcPeer({
      onStatus: (s) => statuses.push(s),
    });
    try {
      const pc = MockRTCPeerConnection.instances[0]!;
      const ch = new MockDataChannel('confidence-rpc');
      ch.readyState = 'open';
      pc.ondatachannel?.({ channel: ch });
      ch.onopen?.();
      expect(statuses).toEqual(['open']);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

      // Sending PING throws on unlock -> transitions immediately to disconnected
      ch.throwOnSend = true;
      document.dispatchEvent(new Event('visibilitychange'));

      // ICE failed on unlock -> transitions immediately to failed
      ch.throwOnSend = false;
      ch.readyState = 'closed';
      pc.iceConnectionState = 'failed';
      document.dispatchEvent(new Event('visibilitychange'));

      // ICE disconnected with non-open channel -> transitions immediately to disconnected
      pc.iceConnectionState = 'disconnected';
      document.dispatchEvent(new Event('visibilitychange'));

      expect(statuses).toEqual(['open', 'disconnected', 'failed', 'disconnected']);
    } finally {
      peer.close();
      if (origVisDesc) {
        Object.defineProperty(document, 'visibilityState', origVisDesc);
      } else {
        Reflect.deleteProperty(document, 'visibilityState');
      }
    }
  });

  it('keeps heartbeat pings running after a transient visibility probe send throw and PONG recovery', () => {
    vi.useFakeTimers();
    const origVisDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    installMockRtc();
    const statuses: string[] = [];
    const peer = new LocalWebRtcPeer(
      { onStatus: (s) => statuses.push(s) },
      undefined,
      { disconnectGraceMs: 4000, heartbeatIntervalMs: 5000 },
    );
    try {
      const pc = MockRTCPeerConnection.instances[0]!;
      const ch = new MockDataChannel('confidence-rpc');
      ch.readyState = 'open';
      pc.ondatachannel?.({ channel: ch });
      ch.onopen?.();
      expect(statuses).toEqual(['open']);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      ch.throwOnSend = true;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(statuses).toEqual(['open', 'disconnected']);

      // Channel recovers via inbound PONG -> periodic PING resumes on next interval
      ch.throwOnSend = false;
      ch.onmessage?.({ data: JSON.stringify({ v: 1, type: 'PONG' }) });
      expect(statuses).toEqual(['open', 'disconnected', 'open']);

      const sentBefore = ch.sent.length;
      vi.advanceTimersByTime(5000);
      expect(ch.sent.slice(sentBefore).some((s) => JSON.parse(s).type === 'PING')).toBe(true);
    } finally {
      peer.close();
      if (origVisDesc) {
        Object.defineProperty(document, 'visibilityState', origVisDesc);
      } else {
        Reflect.deleteProperty(document, 'visibilityState');
      }
      vi.useRealTimers();
    }
  });
});
