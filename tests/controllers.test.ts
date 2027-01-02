import { describe, expect, it, vi } from 'vitest';
import {
  applyClientRpc,
  buildHostSnapshot,
  createInitialRoom,
  revealRound,
  selectRoundMode,
  startGame,
  takeOverPlayerOnHost,
} from '../src/engine/reducer';
import { decodeRpcQr, encodeRpcQr, isClientRpc } from '../src/protocol/qrCodec';
import {
  loadHostStateResult,
  loadPlayerSessionResult,
  type StorageAdapter,
} from '../src/protocol/storage';
import type { LocalWebRtcCallbacks } from '../src/protocol/webrtc';
import type { PeerFactory, PeerLike } from '../src/session/deps';
import { AsyncAttemptGuard } from '../src/session/asyncGuard';
import { HostController } from '../src/session/hostController';
import { PlayerController, createDefaultPlayerSession } from '../src/session/playerController';

function createMemoryStorage(): StorageAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

class FakePeer implements PeerLike {
  isOpen = false;
  sent: unknown[] = [];
  closed = false;
  callbacks: LocalWebRtcCallbacks;
  offerToken = 'W1:FAKEOFFER';
  answerToken = 'W1:FAKEANSWER';
  failAcceptAnswer = false;
  failOffer = false;

  constructor(callbacks: LocalWebRtcCallbacks) {
    this.callbacks = callbacks;
  }

  async createOfferToken(): Promise<string> {
    if (this.failOffer) throw new Error('ICE failed');
    return this.offerToken;
  }

  async acceptOfferAndCreateAnswer(_offerToken?: string): Promise<string> {
    if (this.failOffer) throw new Error('Invalid offer');
    return this.answerToken;
  }

  async acceptAnswerToken(): Promise<void> {
    if (this.failAcceptAnswer) throw new Error('Bad answer QR');
  }

  send(msg: unknown): boolean {
    if (!this.isOpen || this.closed) return false;
    this.sent.push(msg);
    return true;
  }

  close(): void {
    this.closed = true;
    this.isOpen = false;
  }

  simulateOpen(): void {
    this.isOpen = true;
    this.callbacks.onStatus?.('open');
  }

  simulateStatus(s: Parameters<NonNullable<LocalWebRtcCallbacks['onStatus']>>[0]): void {
    if (s !== 'open') this.isOpen = false;
    this.callbacks.onStatus?.(s);
  }

  simulateMessage(msg: Parameters<NonNullable<LocalWebRtcCallbacks['onMessage']>>[0]): void {
    this.callbacks.onMessage?.(msg);
  }
}

function createFakePeerFactory(): { factory: PeerFactory; peers: FakePeer[] } {
  const peers: FakePeer[] = [];
  return {
    peers,
    factory: {
      isSupported: () => true,
      create: (cb) => {
        const p = new FakePeer(cb);
        peers.push(p);
        return p;
      },
    },
  };
}

describe('storage schema validation & corruption recovery', () => {
  it('clears corrupt host/player JSON safely and reports corruptCleared', () => {
    const storage = createMemoryStorage();
    storage.setItem('cb_host_state_v1', '{not json');
    storage.setItem('cb_player_session_v1', JSON.stringify({ v: 1, deviceId: 'd1', seats: [] }));

    const h = loadHostStateResult(storage);
    const p = loadPlayerSessionResult(storage);

    expect(h.value).toBeNull();
    expect(h.corruptCleared).toBe(true);
    expect(storage.getItem('cb_host_state_v1')).toBeNull();

    expect(p.value).toBeNull();
    expect(p.corruptCleared).toBe(true);
    expect(storage.getItem('cb_player_session_v1')).toBeNull();
  });
});

describe('HostController deep module', () => {
  it('handles two concurrent WebRTC RPCs in the same tick with zero lost updates', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const host = new HostController(createInitialRoom('Alice'), { storage, peers: factory });
    const roomId = host.getViewSnapshot().state.roomId;

    // Pair & join Peer 1
    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS1');
    peers[0]!.simulateOpen();
    peers[0]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_bob',
      seq: 1,
      authToken: 'secret_bob_1234',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
    });

    // Pair & join Peer 2
    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS2');
    peers[1]!.simulateOpen();
    peers[1]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_carol',
      seq: 1,
      authToken: 'secret_carol_1234',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Carol',
      players: [{ id: 'p_carol', name: 'Carol', color: '#10b981' }],
    });

    host.startGame();
    host.selectMode('true_false');

    // Burst BOTH bets synchronously!
    peers[0]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_bob',
      round: 1,
      seq: 1,
      authToken: 'secret_bob_1234',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_bob', choice: 'TRUE', token: 8 }],
    });
    peers[1]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_carol',
      round: 1,
      seq: 1,
      authToken: 'secret_carol_1234',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_carol', choice: 'FALSE', token: 4 }],
    });

    const bets = host.getViewSnapshot().state.activeRound.bets;
    expect(bets['p_bob']?.token).toBe(8);
    expect(bets['p_carol']?.token).toBe(4);
    host.dispose();
  });

  it('cleans up failed unbound pairing peers and rejects spoofed deviceIds over bound channels', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const host = new HostController(createInitialRoom('Alice'), { storage, peers: factory });
    const roomId = host.getViewSnapshot().state.roomId;

    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS');
    // Fail BEFORE JOIN_DEVICE
    peers[0]!.simulateStatus('failed');
    expect(peers[0]!.closed).toBe(true);
    expect(host.getViewSnapshot().banner?.kind).toBe('error');

    // Now test rejected JOIN_DEVICE doesn't bind disconnect tracking & spoofing blocked
    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS2');
    peers[1]!.simulateMessage({
      v: 1,
      roomId: 'WRONG1',
      deviceId: 'd_bob',
      seq: 1,
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
    });
    expect(host.getViewSnapshot().state.devices['d_bob']).toBeUndefined();

    // Legit join binds channel to d_bob
    peers[1]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_bob',
      seq: 1,
      authToken: 'tok_bob_123456',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
    });
    host.startGame();
    host.selectMode('true_false');
    // Attempt spoofing another deviceId over Bob's channel
    peers[1]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_other',
      round: 1,
      seq: 1,
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_bob', choice: 'TRUE', token: 9 }],
    });
    expect(host.getViewSnapshot().state.activeRound.bets['p_bob']).toBeUndefined();
    expect(host.getViewSnapshot().banner?.kind).toBe('warn');
    host.dispose();
  });

  it('guards empty 0-bet reveals unless allowEmpty is true, and closes peer on switch to QR', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const host = new HostController(createInitialRoom('Alice'), { storage, peers: factory });
    const roomId = host.getViewSnapshot().state.roomId;

    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS');
    peers[0]!.simulateOpen();
    peers[0]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_bob',
      seq: 1,
      authToken: 'tok_bob_123456',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
    });

    host.startGame();
    host.selectMode('true_false');
    expect(host.revealWithAnswer({ answer: 'TRUE' })).toBe(false);
    expect(host.getViewSnapshot().state.phase).toBe('bet');
    expect(host.revealWithAnswer({ answer: 'TRUE', allowEmpty: true })).toBe(true);
    expect(host.getViewSnapshot().state.phase).toBe('reveal');

    host.setDeviceTransport('d_bob', 'qr');
    expect(peers[0]!.closed).toBe(true);
    expect(host.getViewSnapshot().state.devices['d_bob']?.transport).toBe('qr');
    host.dispose();
  });

  it('does not broadcast duplicate-rev snapshots on connection flaps', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const setSpy = vi.spyOn(storage, 'setItem');
    const host = new HostController(createInitialRoom('Alice'), { storage, peers: factory });
    const roomId = host.getViewSnapshot().state.roomId;

    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS');
    peers[0]!.simulateOpen();
    // Wait: no JOIN_DEVICE yet, so snapshot MUST NOT be sent before auth/join
    expect(peers[0]!.sent.length).toBe(0);

    peers[0]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_bob',
      seq: 1,
      authToken: 'tok_bob_123456',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
    });
    const sentAfterJoin = peers[0]!.sent.length;
    expect(sentAfterJoin).toBe(1);

    // Disconnect flap should NOT broadcast a duplicate-rev snapshot
    peers[0]!.simulateStatus('disconnected');
    expect(peers[0]!.sent.length).toBe(sentAfterJoin);
    expect(setSpy).toHaveBeenCalled();
    host.dispose();
  });
});

describe('PlayerController deep module', () => {
  it('retains Join QR across lobby transition, rejects stale/cross-room sync QRs, and allows manual mode after mode_select QR', () => {
    const storage = createMemoryStorage();
    const { factory } = createFakePeerFactory();
    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });

    let hostState = createInitialRoom('Host');
    player.setRoomId(hostState.roomId);
    const joinQr = player.joinViaQr();
    expect(joinQr?.value.startsWith('E1:')).toBe(true);
    // Join QR MUST still be available even after joined transitioned phase to manual bet
    expect(player.getViewSnapshot().lastBatchQr?.value).toBe(joinQr?.value);

    // Register on host and advance to Round 1 mode_select
    hostState = startGame(hostState);
    const modeQr = encodeRpcQr(buildHostSnapshot(hostState));
    expect(player.ingestHostSyncQr(modeQr)).toBeNull();
    // Bug 1 fix: even after scanning mode_select QR, manual controls stay active (not deadlocked!)
    expect(player.getViewSnapshot().activePhase).toBe('bet');
    player.setManualConfig({ manualMode: 'number_line' });
    expect(player.getViewSnapshot().activePhase).toBe('estimate');

    // Cross-room sync QR MUST be rejected
    const otherRoom = createInitialRoom('Other');
    expect(player.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(otherRoom)))).toMatch(/mismatch/i);

    // Older rev sync QR MUST be rejected
    const staleSnap = { ...buildHostSnapshot(hostState), rev: hostState.rev - 1 };
    expect(player.ingestHostSyncQr(encodeRpcQr(staleSnap))).toMatch(/older/i);
    player.dispose();
  });

  it('tracks editable pendingBetTokens and flushes them on direct manualRound change', () => {
    const storage = createMemoryStorage();
    const { factory } = createFakePeerFactory();
    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    const seatId = player.getViewSnapshot().session.seats[0]!.id;

    player.setRoomId('ABC123');
    player.joinViaQr();
    player.recordBet({ playerId: seatId, choice: 'TRUE', token: 10 });

    // Token 10 is pending (editable), NOT yet permanently burned
    expect(player.getViewSnapshot().ownedSeats[0]!.pendingToken).toBe(10);
    expect(player.getViewSnapshot().ownedSeats[0]!.usedTokens).toEqual([]);

    // Re-editing same round replaces pending token cleanly
    player.recordBet({ playerId: seatId, choice: 'FALSE', token: 7 });
    expect(player.getViewSnapshot().ownedSeats[0]!.pendingToken).toBe(7);
    expect(player.getViewSnapshot().ownedSeats[0]!.usedTokens).toEqual([]);

    // Changing manualRound directly flushes token 7 into usedTokens!
    player.setManualConfig({ manualRound: 2 });
    expect(player.getViewSnapshot().ownedSeats[0]!.usedTokens).toEqual([7]);
    expect(player.getViewSnapshot().ownedSeats[0]!.pendingToken).toBeUndefined();
    player.dispose();
  });

  it('keeps atomic seq across rapid submissions, detects full Host takeover, and closes peer on switchTransport(qr)', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    const seatId = player.getViewSnapshot().session.seats[0]!.id;
    const deviceId = player.getViewSnapshot().session.deviceId;
    const authToken = player.getViewSnapshot().session.authToken!;

    let hostState = createInitialRoom('Host');
    player.setRoomId(hostState.roomId);
    await player.acceptOfferQr('W1:OFFER');
    peers[0]!.simulateOpen();
    // Duplicate 'open' must NOT re-send JOIN_DEVICE
    peers[0]!.simulateOpen();
    expect(peers[0]!.sent.length).toBe(1);

    // Rapid back-to-back submissions must emit strictly increasing seq
    player.recordBet({ playerId: seatId, choice: 'TRUE', token: 10 });
    player.recordBet({ playerId: seatId, choice: 'FALSE', token: 9 });
    const seqs = (peers[0]!.sent as Array<{ seq: number }>).map((m) => m.seq);
    expect(seqs).toEqual([1, 2, 3]);

    // Host takes over all seats -> Player sees takenOverAll = true instead of silent fallback!
    hostState = applyClientRpc(hostState, {
      v: 1,
      roomId: hostState.roomId,
      deviceId,
      seq: 1,
      authToken,
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob',
      players: [{ id: seatId, name: 'Bob', color: '#f59e0b' }],
    }).state;
    hostState = startGame(hostState);
    hostState = selectRoundMode(hostState, 'true_false');
    hostState = revealRound(hostState, 'TRUE');
    const taken = {
      ...hostState,
      rev: hostState.rev + 1,
      players: hostState.players.map((p) =>
        p.id === seatId ? { ...p, deviceId: hostState.hostDeviceId } : p,
      ),
    };
    player.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(taken)));
    expect(player.getViewSnapshot().takenOverAll).toBe(true);

    // Switching to QR closes the active peer
    player.switchTransport('qr');
    expect(peers[0]!.closed).toBe(true);
    player.dispose();
  });

  it('supports partial Host takeover reconnect, reader rotation stability, and webrtc->qr->webrtc offline flag', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const host = new HostController(createInitialRoom('Alice'), { storage, peers: factory });
    const roomId = host.getViewSnapshot().state.roomId;

    // Pair shared phone [Bob, Carol]
    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS1');
    peers[0]!.simulateOpen();
    peers[0]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_shared',
      seq: 1,
      authToken: 'secret_shared_123',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob + Carol',
      players: [
        { id: 'p_bob', name: 'Bob', color: '#f59e0b' },
        { id: 'p_carol', name: 'Carol', color: '#10b981' },
      ],
    });

    // Duplicate JOIN_DEVICE replay while open peer exists MUST NOT kick Bob+Carol
    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS_DUP');
    peers[1]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_shared',
      seq: 1,
      authToken: 'secret_shared_123',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob + Carol',
      players: [
        { id: 'p_bob', name: 'Bob', color: '#f59e0b' },
        { id: 'p_carol', name: 'Carol', color: '#10b981' },
      ],
    });
    expect(peers[0]!.closed).toBe(false);
    expect(peers[1]!.closed).toBe(true);

    host.startGame();
    // Host takes over ONLY Bob (Carol stays on d_shared)
    host.takeOverPlayer('p_bob');

    // Toggle d_shared webrtc -> qr -> webrtc: connected MUST become false (not stale true!)
    host.setDeviceTransport('d_shared', 'qr');
    expect(peers[0]!.closed).toBe(true);
    host.setDeviceTransport('d_shared', 'webrtc');
    expect(host.getViewSnapshot().state.devices['d_shared']?.connected).toBe(false);

    // Reconnect d_shared sending only Carol -> accepted!
    await host.startWebRtcPairing();
    await host.acceptPairingAnswer('W1:ANS2');
    peers[2]!.simulateOpen();
    peers[2]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_shared',
      seq: 2,
      authToken: 'secret_shared_123',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Carol',
      players: [{ id: 'p_carol', name: 'Carol', color: '#10b981' }],
    });
    expect(host.getViewSnapshot().state.devices['d_shared']?.connected).toBe(true);
    // Reconnect with [Bob, Carol] (Bob now Host-owned) is ALSO accepted cleanly!
    host.setDeviceTransport('d_shared', 'qr');
    const partialRes = applyClientRpc(host.getViewSnapshot().state, {
      v: 1,
      roomId,
      deviceId: 'd_shared',
      seq: 3,
      authToken: 'secret_shared_123',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Bob + Carol',
      players: [
        { id: 'p_bob', name: 'Bob', color: '#f59e0b' },
        { id: 'p_carol', name: 'Carol', color: '#10b981' },
      ],
    });
    expect(partialRes.accepted).toBe(true);

    // Reader rotation stability: adding Dave mid-round keeps current reader and advances cleanly
    const currentReader = host.getViewSnapshot().readerPlayer?.id;
    host.addLocalPlayer('Dave');
    expect(host.getViewSnapshot().readerPlayer?.id).toBe(currentReader);
    host.selectMode('true_false');
    host.revealWithAnswer({ answer: 'TRUE', allowEmpty: true });
    host.commitRound();
    expect(host.getViewSnapshot().readerPlayer?.id).not.toBe(currentReader);
    host.dispose();
  });

  it('clears pendingBetTokens on finished snapshot and preserves lastJoinQr on lobby sync', () => {
    const storage = createMemoryStorage();
    const { factory } = createFakePeerFactory();
    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    const seatId = player.getViewSnapshot().session.seats[0]!.id;

    let host = createInitialRoom('Alice', undefined, { totalRounds: 1, tokenValues: [5] });
    player.setRoomId(host.roomId);
    const joinQr = player.joinViaQr()!;
    // Scanning a Lobby QR BEFORE Host registers the player MUST keep lastJoinQr!
    player.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(host)));
    expect(player.getViewSnapshot().lastBatchQr?.value).toBe(joinQr.value);

    // Now test case-insensitive roomId rev check & clearing pendingBetTokens on 'finished'
    host = applyClientRpc(host, {
      v: 1,
      roomId: host.roomId,
      deviceId: player.getViewSnapshot().session.deviceId,
      seq: 1,
      authToken: player.getViewSnapshot().session.authToken,
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Bob',
      players: [{ id: seatId, name: 'Bob', color: '#f59e0b' }],
    }).state;
    host = startGame(host);
    host = selectRoundMode(host, 'true_false');
    player.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(host)));
    expect(player.getViewSnapshot().lastBatchQr).toBeNull();

    player.recordBet({ playerId: seatId, choice: 'TRUE', token: 5 });
    expect(player.getViewSnapshot().ownedSeats[0]!.pendingToken).toBe(5);

    const finishedSnap = {
      ...buildHostSnapshot(revealRound(host, 'TRUE')),
      phase: 'finished' as const,
      rev: host.rev + 5,
    };
    player.ingestHostSyncQr(encodeRpcQr(finishedSnap));
    expect(player.getViewSnapshot().ownedSeats[0]!.pendingToken).toBeUndefined();

    // Lowercase roomId with stale rev MUST be rejected
    const staleLower = { ...finishedSnap, roomId: host.roomId.toLowerCase(), rev: 1 };
    expect(player.ingestHostSyncQr(encodeRpcQr(staleLower))).toMatch(/older/i);
    player.dispose();
  });

  it('wraps Host Offer & Sync QRs as deep-link URLs when getBaseUrl is provided and enforces displayOnly invariants', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const base = 'https://pgrm.github.io/confidence-board/';
    const { createDisplayOnlyRoom } = await import('../src/engine/reducer');
    const host = new HostController(createDisplayOnlyRoom(), {
      storage,
      peers: factory,
      getBaseUrl: () => base,
    });
    const roomId = host.getViewSnapshot().state.roomId;

    // Display-only blocks local seat add/remove/takeover
    expect(host.addLocalPlayer('Sneaky')).toBe(false);
    expect(host.getViewSnapshot().state.players).toEqual([]);

    const syncUrl = host.encodeSyncQr();
    expect(syncUrl.startsWith(`${base}#e=E1:`)).toBe(true);

    await host.startWebRtcPairing();
    const pending = host.getViewSnapshot().pendingPairing!;
    expect(pending.offerToken).toBe('W1:FAKEOFFER');
    expect(pending.offerQrValue).toBe(`${base}#r=${roomId}&w=W1:FAKEOFFER`);

    await host.acceptPairingAnswer('W1:ANS');
    peers[0]!.simulateOpen();
    peers[0]!.simulateMessage({
      v: 1,
      roomId,
      deviceId: 'd_dana',
      seq: 1,
      authToken: 'secret_dana_1234',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Dana',
      players: [{ id: 'p_dana', name: 'Dana', color: '#10b981' }],
    });
    expect(host.getViewSnapshot().state.players).toHaveLength(1);
    host.removeLocalPlayer('p_dana');
    expect(host.getViewSnapshot().state.players).toHaveLength(1);
    host.takeOverPlayer('p_dana');
    expect(host.getViewSnapshot().state.players[0]!.deviceId).toBe('d_dana');
    host.dispose();
  });

  it('PlayerController extracts roomId from deep-link Offer URL, protects live peer from bad SDP, and clears stale pendingOffer on room edit', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });

    // Pending offer pre-fills roomId, cleared if user edits Room Code to a different room
    player.setPendingOffer({ token: 'W1:FAKEOFFER', roomId: 'k7m2p9' });
    expect(player.getViewSnapshot().session.roomId).toBe('K7M2P9');
    player.setRoomId('OTHER1');
    expect(player.getViewSnapshot().pendingOffer).toBeNull();

    // Restore & accept pending offer -> produces Answer QR
    player.setPendingOffer({ token: 'W1:FAKEOFFER', roomId: 'k7m2p9' });
    expect(player.getViewSnapshot().pendingOffer).toEqual({
      token: 'W1:FAKEOFFER',
      roomId: 'K7M2P9',
    });

    const err = await player.acceptPendingOffer();
    expect(err).toBeNull();
    expect(player.getViewSnapshot().pendingOffer).toBeNull();
    expect(player.getViewSnapshot().answerQrToken).toBe('W1:FAKEANSWER');

    // Live healthy peer MUST NOT be closed by a corrupt Offer QR
    peers[0]!.simulateOpen();
    const badErr = await player.acceptOfferQr('W1:CORRUPT!!!');
    expect(badErr).toBeTruthy();
    expect(peers[0]!.closed).toBe(false);

    // Direct acceptOfferQr with deep-link URL for a different room while joined -> rejected
    const joinedPlayer = new PlayerController(
      { ...createDefaultPlayerSession(), joined: true, roomId: 'AAA111' },
      { storage, peers: factory },
    );
    const mismatch = await joinedPlayer.acceptOfferQr(
      'https://pgrm.github.io/confidence-board/#r=ZZZ999&w=W1:FAKEOFFER',
    );
    expect(mismatch).toMatch(/ZZZ999/);
    expect(mismatch).toMatch(/AAA111/);
    player.dispose();
    joinedPlayer.dispose();
  });

  it('supports unified C1 combined Return QR join -> immediate registration -> Live Wi-Fi upgrade AND Offline QR fallback', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const { compressSdp } = await import('../src/protocol/sdpCodec');
    const answerSdp = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'a=group:BUNDLE 0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
      'a=ice-ufrag:AbCd1234',
      'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
      'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
      'a=setup:active',
      'a=mid:0',
      'a=sctp-port:5000',
      'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
      'a=end-of-candidates',
    ].join('\r\n') + '\r\n';
    const realAnswer = compressSdp({ type: 'answer', sdp: answerSdp });
    const realOffer = compressSdp({ type: 'offer', sdp: answerSdp.replace('active', 'actpass') });

    const host = new HostController(createInitialRoom('Alice'), {
      storage,
      peers: factory,
      getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      nextOfferDelayMs: 0,
    });
    const roomId = host.getViewSnapshot().state.roomId;

    // Host auto-prepares inline Join QR
    await host.prepareLobbyJoinQr();
    expect(host.getViewSnapshot().lobbyJoinQr.hasWebRtcOffer).toBe(true);
    expect(host.getViewSnapshot().lobbyJoinQr.value).toContain(`#r=${roomId}&w=`);

    // Player loads Offer & calls joinUnified() -> emits C1: Return QR
    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    player.setPendingOffer({ token: realOffer, roomId });
    player.updateSeatDraft(0, { name: 'Bob' });
    const origCreate = factory.create;
    factory.create = (cb) => {
      const p = origCreate(cb) as FakePeer;
      p.answerToken = realAnswer;
      return p;
    };
    const returnQr = await player.joinUnified();
    expect(returnQr?.value.startsWith('C1:')).toBe(true);

    // Host scans C1: ONCE -> Bob is registered immediately in Offline QR mode
    const err = await host.ingestReturnOrClientQr(returnQr!.value);
    expect(err).toBeNull();
    expect(host.getViewSnapshot().state.players.some((p) => p.name === 'Bob')).toBe(true);
    const bobDevId = host.getViewSnapshot().state.players.find((p) => p.name === 'Bob')!.deviceId;
    expect(host.getViewSnapshot().state.devices[bobDevId]?.transport).toBe('qr');

    // Double-scanning Bob's duplicate C1: QR must NOT steal or destroy the regenerated Offer QR or pending slot!
    const offerBeforeDup = host.getViewSnapshot().lobbyJoinQr.value;
    const slotBeforeDup = host.getViewSnapshot().pendingPairing?.slotId;
    const peerCountBeforeDup = peers.length;
    expect(offerBeforeDup).toContain('#r=');
    expect(slotBeforeDup).toBeTruthy();
    await host.ingestReturnOrClientQr(returnQr!.value);
    expect(host.getViewSnapshot().lobbyJoinQr.value).toBe(offerBeforeDup);
    expect(host.getViewSnapshot().pendingPairing?.slotId).toBe(slotBeforeDup);
    expect(peers.length).toBe(peerCountBeforeDup);

    // When Host's pending peer opens -> upgrades Bob automatically to Live Wi-Fi!
    peers[0]!.simulateOpen();
    expect(host.getViewSnapshot().state.devices[bobDevId]?.transport).toBe('webrtc');
    expect(host.getViewSnapshot().state.devices[bobDevId]?.connected).toBe(true);

    // Second friend gets graceful Offline QR fallback + diagnostics banner when Answer fails!
    const player2 = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    player2.setPendingOffer({ token: realOffer, roomId });
    player2.updateSeatDraft(0, { name: 'Carol' });
    const returnQr2 = await player2.joinUnified();
    const pendingHostSlotPeer = peers[peers.length - 2]!;
    pendingHostSlotPeer.failAcceptAnswer = true;
    await host.ingestReturnOrClientQr(returnQr2!.value);
    expect(host.getViewSnapshot().state.players.some((p) => p.name === 'Carol')).toBe(true);
    expect(host.getViewSnapshot().banner?.showDiagnostics).toBe(true);

    host.dispose();
    player.dispose();
    player2.dispose();
  });

  it('cancels pending C1 upgrade slot when Host switches device to Offline QR', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const { compressSdp } = await import('../src/protocol/sdpCodec');
    const answerSdp =
      [
        'v=0',
        'o=- 1 2 IN IP4 127.0.0.1',
        's=-',
        't=0 0',
        'a=group:BUNDLE 0',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'c=IN IP4 0.0.0.0',
        'a=ice-ufrag:AbCd1234',
        'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
        'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
        'a=setup:active',
        'a=mid:0',
        'a=sctp-port:5000',
        'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
        'a=end-of-candidates',
      ].join('\r\n') + '\r\n';
    const realAnswer = compressSdp({ type: 'answer', sdp: answerSdp });
    const realOffer = compressSdp({ type: 'offer', sdp: answerSdp.replace('active', 'actpass') });

    const host = new HostController(createInitialRoom('Alice'), {
      storage,
      peers: factory,
      getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      nextOfferDelayMs: 0,
    });
    const roomId = host.getViewSnapshot().state.roomId;
    await host.prepareLobbyJoinQr();
    const upgradingPeer = peers[0]!;

    const origCreate = factory.create;
    factory.create = (cb) => {
      const p = origCreate(cb) as FakePeer;
      p.answerToken = realAnswer;
      return p;
    };
    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    player.setPendingOffer({ token: realOffer, roomId });
    player.updateSeatDraft(0, { name: 'Bob' });
    const returnQr = await player.joinUnified();

    expect(await host.ingestReturnOrClientQr(returnQr!.value)).toBeNull();
    const bobDevId = host.getViewSnapshot().state.players.find((p) => p.name === 'Bob')!.deviceId;
    expect(host.getViewSnapshot().state.devices[bobDevId]?.transport).toBe('qr');

    // Host explicitly switches Bob to Offline QR while Wi-Fi upgrade is still pending
    host.setDeviceTransport(bobDevId, 'webrtc');
    host.setDeviceTransport(bobDevId, 'qr');
    expect(upgradingPeer.closed).toBe(true);

    // Stale open callback must NOT override Host's Offline QR choice
    upgradingPeer.simulateOpen();
    expect(host.getViewSnapshot().state.devices[bobDevId]?.transport).toBe('qr');

    host.dispose();
    player.dispose();
  });

  it('persists wasRegisteredOnHost across reload so between-game seat removal marks takenOverAll', () => {
    const storage = createMemoryStorage();
    let hostState = createInitialRoom('Alice');
    const pSess = createDefaultPlayerSession();
    pSess.roomId = hostState.roomId;
    pSess.joined = true;
    pSess.seats = [{ id: 'p_bob', name: 'Bob', color: '#f97316' }];
    hostState = applyClientRpc(hostState, {
      v: 1,
      roomId: hostState.roomId,
      deviceId: pSess.deviceId,
      seq: 1,
      authToken: pSess.authToken,
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Bob Phone',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f97316' }],
    }).state;
    hostState = startGame(hostState);

    const player1 = new PlayerController(pSess, { storage });
    player1.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(hostState)));
    player1.dispose();

    // Reload from persisted storage
    const reloaded = loadPlayerSessionResult(storage).value!;
    expect(reloaded.wasRegisteredOnHost).toBe(true);
    const player2 = new PlayerController(reloaded, { storage });

    // Host removes Bob's seat and sends a newer snapshot without Bob's device
    const removedHost: typeof hostState = {
      ...hostState,
      rev: hostState.rev + 1,
      players: hostState.players.filter((p) => p.id !== 'p_bob'),
    };
    player2.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(removedHost)));
    expect(player2.getViewSnapshot().takenOverAll).toBe(true);
    expect(player2.getViewSnapshot().ownedSeats).toHaveLength(0);
    player2.dispose();
  });

  it('does not resurrect saved session when leaving during pending joinUnified()', async () => {
    const storage = createMemoryStorage();
    let rejectAnswer!: (err: Error) => void;
    const factory: PeerFactory = {
      isSupported: () => true,
      create: (callbacks) => {
        const p = new FakePeer(callbacks);
        p.acceptOfferAndCreateAnswer = () =>
          new Promise<string>((_, reject) => {
            rejectAnswer = reject;
          });
        return p;
      },
    };

    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    player.setPendingOffer({ token: 'W1:OFFER', roomId: 'ROOM99' });
    player.updateSeatDraft(0, { name: 'Dana' });
    const pendingJoin = player.joinUnified();

    player.leaveAndClear();
    expect(loadPlayerSessionResult(storage).value).toBeNull();

    rejectAnswer(new Error('Peer closed.'));
    const result = await pendingJoin;
    expect(result).toBeNull();
    expect(loadPlayerSessionResult(storage).value).toBeNull();
  });

  it('does not let late joinUnified() overwrite seats after Skip Wi-Fi (joinViaQr)', async () => {
    const storage = createMemoryStorage();
    let resolveAnswer!: (tok: string) => void;
    const factory: PeerFactory = {
      isSupported: () => true,
      create: (callbacks) => {
        const p = new FakePeer(callbacks);
        p.acceptOfferAndCreateAnswer = () =>
          new Promise<string>((resolve) => {
            resolveAnswer = resolve;
          });
        return p;
      },
    };

    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    player.setPendingOffer({ token: 'W1:OFFER', roomId: 'ROOM99' });
    player.updateSeatDraft(0, { name: 'Dana' });
    const pendingJoin = player.joinUnified();

    // User adds a second seat and chooses Offline QR (Skip Wi-Fi)
    player.addSeatDraft();
    player.updateSeatDraft(1, { name: 'Eli' });
    const offlineQr = player.joinViaQr();
    expect(offlineQr?.value.startsWith('E1:')).toBe(true);
    expect(player.getViewSnapshot().session.seats).toHaveLength(2);

    // Earlier unified attempt completes late -> must be ignored
    resolveAnswer('W1:LATE_ANSWER');
    const lateResult = await pendingJoin;
    expect(lateResult).toBeNull();
    expect(player.getViewSnapshot().session.seats).toHaveLength(2);
    expect(player.getViewSnapshot().lastBatchQr?.value).toBe(offlineQr?.value);
    player.dispose();
  });

  it('does not record HANDSHAKE_OR_APP_BUG diagnosis for post-connect DataChannel error', async () => {
    const { clearDiagnostics, getLatestDiagnosis } = await import('../src/protocol/diagnostics');
    clearDiagnostics();
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const player = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    player.setPendingOffer({ token: 'W1:OFFER', roomId: 'ROOM99' });
    player.updateSeatDraft(0, { name: 'Dana' });
    await player.joinUnified();

    const activePeer = peers[0]!;
    activePeer.simulateOpen();
    expect(player.getViewSnapshot().isRtcOpen).toBe(true);

    activePeer.callbacks.onError?.(new Error('WebRTC DataChannel error.'));
    expect(getLatestDiagnosis()).toBeNull();
    expect(player.getViewSnapshot().banner?.text).toContain('hiccup');
    player.dispose();
  });

  it('validates completedGames and player session flags in storage', () => {
    const storage = createMemoryStorage();
    const baseRoom = createInitialRoom('Alice');
    const validCompleted = {
      gameNumber: 1,
      finishedAt: 1000,
      totalRounds: 1,
      standings: [
        { playerId: baseRoom.players[0]!.id, name: 'Alice', color: '#3b82f6', score: 5, rank: 1, won: true },
      ],
      history: [],
    };
    storage.setItem(
      'cb_host_state_v1',
      JSON.stringify({ ...baseRoom, completedGames: [validCompleted] }),
    );
    expect(loadHostStateResult(storage).value?.completedGames).toHaveLength(1);

    // Non-array completedGames rejected
    storage.setItem(
      'cb_host_state_v1',
      JSON.stringify({ ...baseRoom, completedGames: 'bad' }),
    );
    expect(loadHostStateResult(storage).corruptCleared).toBe(true);

    // Bad completedGames item rejected
    storage.setItem(
      'cb_host_state_v1',
      JSON.stringify({ ...baseRoom, completedGames: [{ ...validCompleted, gameNumber: 0 }] }),
    );
    expect(loadHostStateResult(storage).corruptCleared).toBe(true);

    // Bad standing entry inside completedGames rejected
    storage.setItem(
      'cb_host_state_v1',
      JSON.stringify({
        ...baseRoom,
        completedGames: [{ ...validCompleted, standings: [{ playerId: '__proto__' }] }],
      }),
    );
    expect(loadHostStateResult(storage).corruptCleared).toBe(true);

    // Backfills missing gameNumber, completedGames, displayOnly
    const legacy = { ...baseRoom } as Record<string, unknown>;
    delete legacy['gameNumber'];
    delete legacy['completedGames'];
    delete legacy['displayOnly'];
    storage.setItem('cb_host_state_v1', JSON.stringify(legacy));
    const backfilled = loadHostStateResult(storage).value!;
    expect(backfilled.gameNumber).toBe(1);
    expect(backfilled.completedGames).toEqual([]);
    expect(backfilled.displayOnly).toBe(false);

    // Rejects invalid player session flags & pendingBetTokens
    const validSess = createDefaultPlayerSession();
    storage.setItem(
      'cb_player_session_v1',
      JSON.stringify({ ...validSess, manualOverrideActive: 'yes' }),
    );
    expect(loadPlayerSessionResult(storage).corruptCleared).toBe(true);

    storage.setItem(
      'cb_player_session_v1',
      JSON.stringify({ ...validSess, wasRegisteredOnHost: 'yes' }),
    );
    expect(loadPlayerSessionResult(storage).corruptCleared).toBe(true);

    storage.setItem(
      'cb_player_session_v1',
      JSON.stringify({ ...validSess, pendingBetTokens: { round: 0, byPlayerId: {} } }),
    );
    expect(loadPlayerSessionResult(storage).corruptCleared).toBe(true);

    storage.setItem(
      'cb_player_session_v1',
      JSON.stringify({ ...validSess, pendingBetTokens: { round: 1, byPlayerId: { p_1: -5 } } }),
    );
    expect(loadPlayerSessionResult(storage).corruptCleared).toBe(true);
  });

  it('covers HostController multi-game, lobby removal, token config, and QR/WebRTC error paths', async () => {
    vi.useFakeTimers();
    const disposables: Array<{ dispose(): void }> = [];
    try {
      const { clearDiagnostics, getLatestDiagnosis } = await import('../src/protocol/diagnostics');
      const { compressSdp } = await import('../src/protocol/sdpCodec');
      clearDiagnostics();
      const storage = createMemoryStorage();
      const { factory, peers } = createFakePeerFactory();
      const answerSdp =
        [
          'v=0',
          'o=- 1 2 IN IP4 127.0.0.1',
          's=-',
          't=0 0',
          'a=group:BUNDLE 0',
          'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
          'c=IN IP4 0.0.0.0',
          'a=ice-ufrag:AbCd1234',
          'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
          'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
          'a=setup:active',
          'a=mid:0',
          'a=sctp-port:5000',
          'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
          'a=end-of-candidates',
        ].join('\r\n') + '\r\n';
      const realAnswer = compressSdp({ type: 'answer', sdp: answerSdp });
      const realOffer = compressSdp({ type: 'offer', sdp: answerSdp.replace('active', 'actpass') });

      const host = new HostController(createInitialRoom('Alice'), {
        storage,
        peers: factory,
        getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      });
      const roomId = host.getViewSnapshot().state.roomId;

      // Token config validation + valid update
      expect(host.updateTokensFromText('abc, -1')).toBe(false);
      expect(host.updateTokensFromText('10, 5, 5')).toBe(true);
      expect(host.getViewSnapshot().state.config.tokenValues).toEqual([5, 10]);

      // Malformed C1: returns error
      expect(await host.ingestReturnOrClientQr('C1:BAD')).toBeTruthy();

      // C1: with no pending offer slot -> registers in Offline QR + OFFER_EXPIRED_OR_USED
      const origCreate = factory.create;
      factory.create = (cb) => {
        const p = origCreate(cb) as FakePeer;
        p.answerToken = realAnswer;
        return p;
      };
      const bob = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
      bob.setPendingOffer({ token: realOffer, roomId });
      bob.updateSeatDraft(0, { name: 'Bob' });
      const bobReturn = await bob.joinUnified();
      clearDiagnostics();
      expect(await host.ingestReturnOrClientQr(bobReturn!.value)).toBeNull();
      expect(getLatestDiagnosis()?.code).toBe('OFFER_EXPIRED_OR_USED');
      const bobId = host.getViewSnapshot().state.players.find((p) => p.name === 'Bob')!.id;
      const bobDevId = host.getViewSnapshot().state.players.find((p) => p.name === 'Bob')!.deviceId;

      // Prepare lobby QR -> Carol C1: joins and stays pending -> ICE timeout falls back cleanly
      await host.prepareLobbyJoinQr();
      const carolPeer = peers[peers.length - 1]!;
      const carol = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
      carol.setPendingOffer({ token: realOffer, roomId });
      carol.updateSeatDraft(0, { name: 'Carol' });
      const carolReturn = await carol.joinUnified();
      expect(await host.ingestReturnOrClientQr(carolReturn!.value)).toBeNull();
      const carolId = host.getViewSnapshot().state.players.find((p) => p.name === 'Carol')!.id;

      // Advance past 12s unbound handshake timeout -> closes pending peer & warns
      vi.advanceTimersByTime(13000);
      expect(carolPeer.closed).toBe(true);
      expect(host.getViewSnapshot().banner?.kind).toBe('warn');

      // Remove Carol in lobby
      host.removePlayerInLobby(carolId);
      expect(host.getViewSnapshot().state.players.some((p) => p.id === carolId)).toBe(false);

      // Pair Dave via direct W1: offer/answer flow + bound peer disconnect
      await host.startWebRtcPairing();
      const davePeer = peers[peers.length - 1]!;
      host.openAnswerScanner();
      expect(host.getViewSnapshot().pairingStep).toBe('scan_answer');
      host.backToOfferDisplay();
      expect(host.getViewSnapshot().pairingStep).toBe('show_offer');
      expect(await host.acceptPairingAnswer(realAnswer)).toBeNull();
      expect(host.getViewSnapshot().banner?.text).toContain('Pairing answer accepted');
      davePeer.callbacks.onStatus?.('failed');
      host.cancelWebRtcPairing();
      expect(davePeer.closed).toBe(true);

      // Play through a 1-token game -> startNextGame -> returnToTableLobby
      expect(host.updateTokensFromText('5')).toBe(true);
      host.startGame();
      expect(host.updateTokensFromText('1,2')).toBe(false);
      // Cannot remove player outside lobby
      host.removePlayerInLobby(bobId);
      expect(host.getViewSnapshot().state.players.some((p) => p.id === bobId)).toBe(true);

      host.selectMode('true_false');
      host.submitLocalBets([{ playerId: host.getViewSnapshot().state.players[0]!.id, choice: 'TRUE', token: 5 }]);
      host.revealWithAnswer({ answer: 'TRUE' });
      host.commitRound();
      expect(host.getViewSnapshot().state.phase).toBe('finished');

      host.returnToTableLobby();
      expect(host.getViewSnapshot().state.phase).toBe('lobby');
      expect(host.getViewSnapshot().state.gameNumber).toBe(2);

      // Remove Bob in lobby cleans up device entry
      host.removePlayerInLobby(bobId);
      expect(host.getViewSnapshot().state.devices[bobDevId]).toBeUndefined();

      // Play Game 2 and test startNextGame() from finished
      host.startGame();
      host.selectMode('true_false');
      host.submitLocalBets([{ playerId: host.getViewSnapshot().state.players[0]!.id, choice: 'TRUE', token: 5 }]);
      host.revealWithAnswer({ answer: 'TRUE' });
      host.commitRound();
      expect(host.getViewSnapshot().state.phase).toBe('finished');
      host.startNextGame();
      expect(host.getViewSnapshot().state.gameNumber).toBe(3);
      expect(host.getViewSnapshot().banner?.text).toContain('Game 3 started');

      // Unsupported WebRTC path on prepareLobbyJoinQr
      const unsupportedHost = new HostController(createInitialRoom('Eve'), {
        storage,
        peers: { isSupported: () => false, create: factory.create },
        getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      });
      await unsupportedHost.prepareLobbyJoinQr();
      expect(unsupportedHost.getViewSnapshot().lobbyJoinQr.hasWebRtcOffer).toBe(false);
      expect(unsupportedHost.getViewSnapshot().lobbyJoinQr.ready).toBe(true);

      // Offer creation error records diagnosis and sets lobbyQrError
      const failingFactory: PeerFactory = {
        isSupported: () => true,
        create: (cb) => {
          const p = new FakePeer(cb);
          p.failOffer = true;
          return p;
        },
      };
      const failHost = new HostController(createInitialRoom('Frank'), {
        storage,
        peers: failingFactory,
        getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      });
      await failHost.prepareLobbyJoinQr(true);
      expect(failHost.getViewSnapshot().lobbyJoinQr.error).toContain('ICE failed');

      // Deactivate during pending prep doesn't leave lobbyQrPreparing stuck
      let resolveOffer!: (tok: string) => void;
      const deferredFactory: PeerFactory = {
        isSupported: () => true,
        create: (cb) => {
          const p = new FakePeer(cb);
          p.createOfferToken = () =>
            new Promise<string>((res) => {
              resolveOffer = res;
            });
          return p;
        },
      };
      const strictHost = new HostController(createInitialRoom('Grace'), {
        storage,
        peers: deferredFactory,
        getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      });
      const firstPrep = strictHost.prepareLobbyJoinQr(true);
      strictHost.deactivate();
      strictHost.activate();
      resolveOffer(realOffer);
      await firstPrep;
      expect(strictHost.getViewSnapshot().lobbyJoinQr.ready).toBe(false);
      // Remounted prepareLobbyJoinQr must not be stuck behind stale lobbyQrPreparing flag
      const secondPrep = strictHost.prepareLobbyJoinQr(true);
      resolveOffer(realOffer);
      await secondPrep;
      expect(strictHost.getViewSnapshot().lobbyJoinQr.ready).toBe(true);

      // Unbound pairing timeout path
      const timeoutHost = new HostController(createInitialRoom('Hank'), {
        storage,
        peers: factory,
        getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      });
      await timeoutHost.startWebRtcPairing();
      await timeoutHost.acceptPairingAnswer(realAnswer);
      vi.advanceTimersByTime(13000);
      expect(timeoutHost.getViewSnapshot().banner?.kind).toBe('error');

      // Error on bound peer before open keeps player in Offline QR mode
      const errHost = new HostController(createInitialRoom('Iris'), {
        storage,
        peers: factory,
        getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      });
      await errHost.prepareLobbyJoinQr();
      const errPeer = peers[peers.length - 1]!;
      const jack = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
      jack.setPendingOffer({ token: realOffer, roomId: errHost.getViewSnapshot().state.roomId });
      jack.updateSeatDraft(0, { name: 'Jack' });
      const jackReturn = await jack.joinUnified();
      await errHost.ingestReturnOrClientQr(jackReturn!.value);
      errPeer.callbacks.onError?.(new Error('DTLS failed'));
      expect(errHost.getViewSnapshot().banner?.text).toContain('Jack');

      host.resetAndClear();
      expect(loadHostStateResult(storage).value).toBeNull();
      disposables.push(bob, carol, jack, unsupportedHost, failHost, strictHost, timeoutHost, errHost);
    } finally {
      for (const c of disposables) c.dispose();
      vi.useRealTimers();
    }
  });

  it('covers PlayerController joinUnified error paths, pairing timeouts, and Game 2 snapshot reset', async () => {
    vi.useFakeTimers();
    try {
      const { clearDiagnostics, getLatestDiagnosis } = await import('../src/protocol/diagnostics');
      clearDiagnostics();
      const storage = createMemoryStorage();
      const { factory, peers } = createFakePeerFactory();

      // Empty room returns null with error banner
      const p0 = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
      expect(await p0.joinUnified()).toBeNull();
      expect(p0.getViewSnapshot().banner?.kind).toBe('error');

      // No pendingOffer falls back to joinViaQr
      p0.setRoomId('ROOM11');
      const plainQr = await p0.joinUnified();
      expect(plainQr?.value.startsWith('E1:')).toBe(true);
      p0.dispose();

      // Unsupported WebRTC -> UNSUPPORTED_BROWSER + Offline QR
      const pUnsup = new PlayerController(createDefaultPlayerSession(), {
        storage,
        peers: { isSupported: () => false, create: factory.create },
      });
      pUnsup.setPendingOffer({ token: 'W1:OFFER', roomId: 'ROOM22' });
      const uQr = await pUnsup.joinUnified();
      expect(uQr?.value.startsWith('E1:')).toBe(true);
      expect(getLatestDiagnosis()?.code).toBe('UNSUPPORTED_BROWSER');
      pUnsup.dispose();

      // peers.create throwing -> HANDSHAKE_OR_APP_BUG + Offline QR
      clearDiagnostics();
      const pThrow = new PlayerController(createDefaultPlayerSession(), {
        storage,
        peers: {
          isSupported: () => true,
          create: () => {
            throw new Error('RTCPeerConnection boom');
          },
        },
      });
      pThrow.setPendingOffer({ token: 'W1:OFFER', roomId: 'ROOM33' });
      const tQr = await pThrow.joinUnified();
      expect(tQr?.value.startsWith('E1:')).toBe(true);
      expect(getLatestDiagnosis()?.code).toBe('HANDSHAKE_OR_APP_BUG');
      pThrow.dispose();

      // No local Wi-Fi UDP candidates -> NO_LOCAL_CANDIDATES + Offline QR
      clearDiagnostics();
      const pNoCand = new PlayerController(createDefaultPlayerSession(), {
        storage,
        peers: {
          isSupported: () => true,
          create: (cb) => {
            const p = new FakePeer(cb);
            p.acceptOfferAndCreateAnswer = async () => {
              throw new Error('No local Wi-Fi UDP candidates gathered');
            };
            return p;
          },
        },
      });
      pNoCand.setPendingOffer({ token: 'W1:OFFER', roomId: 'ROOM44' });
      const nQr = await pNoCand.joinUnified();
      expect(nQr?.value.startsWith('E1:')).toBe(true);
      expect(getLatestDiagnosis()?.code).toBe('NO_LOCAL_CANDIDATES');
      expect(pNoCand.getViewSnapshot().banner?.showDiagnostics).toBe(true);
      pNoCand.dispose();

      // Pairing callbacks: onWarning, pairing onError, pairing failed, connect timeout
      const pPair = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
      pPair.setPendingOffer({ token: 'W1:OFFER', roomId: 'ROOM55' });
      await pPair.joinUnified();
      const pairPeer = peers[peers.length - 1]!;
      pairPeer.callbacks.onWarning?.(new Error('bad frame'));
      expect(pPair.getViewSnapshot().banner?.text).toContain('malformed');

      clearDiagnostics();
      pairPeer.callbacks.onError?.(new Error('ICE error'));
      expect(getLatestDiagnosis()?.code).toBe('HANDSHAKE_OR_APP_BUG');

      pairPeer.callbacks.onStatus?.('failed');
      expect(pPair.getViewSnapshot().banner?.showDiagnostics).toBe(true);

      // Fresh joinUnified -> 120s connect timer expiry
      const pExpire = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
      pExpire.setPendingOffer({ token: 'W1:OFFER', roomId: 'ROOM66' });
      await pExpire.joinUnified();
      const expPeer = peers[peers.length - 1]!;
      vi.advanceTimersByTime(121000);
      expect(expPeer.closed).toBe(true);
      expect(pExpire.getViewSnapshot().banner?.text).toContain('expired');

      // Multi-game snapshot reset on Game 2
      let hostState = createInitialRoom('Alice');
      const pMulti = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
      pMulti.setRoomId(hostState.roomId);
      pMulti.updateSeatDraft(0, { name: 'Zoe' });
      pMulti.joinViaQr();
      const pId = pMulti.getViewSnapshot().session.seats[0]!.id;
      hostState = applyClientRpc(hostState, {
        v: 1,
        roomId: hostState.roomId,
        deviceId: pMulti.getViewSnapshot().session.deviceId,
        seq: 1,
        authToken: pMulti.getViewSnapshot().session.authToken,
        type: 'JOIN_DEVICE',
        transport: 'qr',
        label: 'Zoe',
        players: [{ id: pId, name: 'Zoe', color: '#3b82f6' }],
      }).state;
      hostState = startGame(hostState);
      hostState = selectRoundMode(hostState, 'true_false');
      pMulti.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(hostState)));
      pMulti.recordBet({ playerId: pId, choice: 'TRUE', token: 5 });

      const g2State = {
        ...hostState,
        gameNumber: 2,
        rev: hostState.rev + 5,
        round: 1,
        players: hostState.players.map((p) => ({ ...p, score: 0, usedTokens: [] })),
      };
      pMulti.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(g2State)));
      expect(pMulti.getViewSnapshot().banner?.text).toContain('Game 2 ready');
      expect(pMulti.getViewSnapshot().session.localUsedTokens).toEqual({ [pId]: [] });
      expect(pMulti.getViewSnapshot().draftBets).toEqual({});

      pPair.dispose();
      pExpire.dispose();
      pMulti.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates pending joinUnified() when seats or pendingOffer change without clicking Skip Wi-Fi', async () => {
    const storage = createMemoryStorage();
    let resolveAnswer!: (tok: string) => void;
    const factory: PeerFactory = {
      isSupported: () => true,
      create: (callbacks) => {
        const p = new FakePeer(callbacks);
        p.acceptOfferAndCreateAnswer = () =>
          new Promise<string>((resolve) => {
            resolveAnswer = resolve;
          });
        return p;
      },
    };

    // Case 1: adding a seat cancels pending join so late completion cannot drop the 2nd seat
    const p1 = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    p1.setPendingOffer({ token: 'W1:OFFER1', roomId: 'ROOM11' });
    p1.updateSeatDraft(0, { name: 'Dana' });
    const pending1 = p1.joinUnified();

    p1.addSeatDraft();
    p1.updateSeatDraft(1, { name: 'Eli' });
    resolveAnswer('W1:LATE1');
    expect(await pending1).toBeNull();
    expect(p1.getViewSnapshot().session.seats).toHaveLength(2);
    expect(p1.getViewSnapshot().session.joined).toBe(false);
    p1.dispose();

    // Case 2: staging a new room offer cancels pending join so late completion cannot revert room
    const p2 = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    p2.setPendingOffer({ token: 'W1:OFFER1', roomId: 'ROOM11' });
    p2.updateSeatDraft(0, { name: 'Dana' });
    const pending2 = p2.joinUnified();

    p2.setPendingOffer({ token: 'W1:OFFER2', roomId: 'ROOM22' });
    resolveAnswer('W1:LATE2');
    expect(await pending2).toBeNull();
    expect(p2.getViewSnapshot().session.roomId).toBe('ROOM22');
    expect(p2.getViewSnapshot().pendingOffer?.roomId).toBe('ROOM22');
    expect(p2.getViewSnapshot().session.joined).toBe(false);
    p2.dispose();
  });

  it('keeps Phone 1 connected when Phone 2 joins via C1: and across Refresh QR', async () => {
    const storage = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const { compressSdp } = await import('../src/protocol/sdpCodec');
    const answerSdp =
      [
        'v=0',
        'o=- 1 2 IN IP4 127.0.0.1',
        's=-',
        't=0 0',
        'a=group:BUNDLE 0',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'c=IN IP4 0.0.0.0',
        'a=ice-ufrag:AbCd1234',
        'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
        'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
        'a=setup:active',
        'a=mid:0',
        'a=sctp-port:5000',
        'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
        'a=end-of-candidates',
      ].join('\r\n') + '\r\n';
    const realAnswer = compressSdp({ type: 'answer', sdp: answerSdp });
    const realOffer = compressSdp({ type: 'offer', sdp: answerSdp.replace('active', 'actpass') });

    const host = new HostController(createInitialRoom('Host'), {
      storage,
      peers: factory,
      getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      nextOfferDelayMs: 0,
    });
    const roomId = host.getViewSnapshot().state.roomId;
    await host.prepareLobbyJoinQr();
    expect(host.getViewSnapshot().lobbyJoinQr.offerGeneration).toBe(1);
    const hostPeer1 = peers[peers.length - 1]!;

    const origCreate = factory.create;
    factory.create = (cb) => {
      const p = origCreate(cb) as FakePeer;
      p.answerToken = realAnswer;
      return p;
    };

    const p1 = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    p1.setPendingOffer({ token: realOffer, roomId });
    p1.updateSeatDraft(0, { name: 'Phone1' });
    const r1 = await p1.joinUnified();
    expect(await host.ingestReturnOrClientQr(r1!.value)).toBeNull();
    hostPeer1.simulateOpen();
    expect(host.getViewSnapshot().lobbyJoinQr.offerGeneration).toBe(2);
    const hostPeer2 = peers[peers.length - 1]!;

    const p2 = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    p2.setPendingOffer({ token: realOffer, roomId });
    p2.updateSeatDraft(0, { name: 'Phone2' });
    const r2 = await p2.joinUnified();
    expect(await host.ingestReturnOrClientQr(r2!.value)).toBeNull();
    hostPeer2.simulateOpen();

    // Refresh QR while both connected must NOT close either Phone 1 or Phone 2
    await host.prepareLobbyJoinQr(true);
    expect(hostPeer1.closed).toBe(false);
    expect(hostPeer2.closed).toBe(false);

    const dev1 = host.getViewSnapshot().state.players.find((p) => p.name === 'Phone1')!.deviceId;
    const dev2 = host.getViewSnapshot().state.players.find((p) => p.name === 'Phone2')!.deviceId;
    expect(host.getViewSnapshot().state.devices[dev1]?.connected).toBe(true);
    expect(host.getViewSnapshot().state.devices[dev2]?.connected).toBe(true);

    const sentBefore1 = hostPeer1.sent.length;
    const sentBefore2 = hostPeer2.sent.length;
    host.startGame();
    expect(hostPeer1.sent.length).toBeGreaterThan(sentBefore1);
    expect(hostPeer2.sent.length).toBeGreaterThan(sentBefore2);

    // Disconnect Phone1 -> Host surfaces disconnectedDevices & warning banner
    hostPeer1.simulateStatus('closed');
    expect(host.getViewSnapshot().disconnectedDevices).toHaveLength(1);
    expect(host.getViewSnapshot().disconnectedDevices[0]!.names).toBe('Phone1');
    expect(host.getViewSnapshot().banner?.text).toContain('disconnected');

    // Host edits Phone1's name/color and blocks duplicate color with Phone2
    const p1Id = host.getViewSnapshot().state.players.find((p) => p.name === 'Phone1')!.id;
    const p2Color = host.getViewSnapshot().state.players.find((p) => p.name === 'Phone2')!.color;
    expect(host.updatePlayerProfile(p1Id, { color: p2Color })).toContain('taken');
    expect(host.updatePlayerProfile(p1Id, { name: 'Phone1-Renamed', color: '#84cc16' })).toBeNull();
    expect(host.getViewSnapshot().state.players.find((p) => p.id === p1Id)?.name).toBe('Phone1-Renamed');

    // Offline player profile update returns an E1: UPDATE_PROFILE QR once registered & disconnected
    expect(p1.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(host.getViewSnapshot().state)))).toBeNull();
    const offlineUpdate = p1.updateOwnedProfiles([
      { id: p1.getViewSnapshot().session.seats[0]!.id, name: 'Phone1-QR', color: '#0ea5e9' },
    ]);
    expect(offlineUpdate.error).toBeNull();
    expect(offlineUpdate.qr?.value.startsWith('E1:')).toBe(true);

    host.dispose();
    p1.dispose();
    p2.dispose();
  });

  it('keeps lobbyJoinQr unready during the default 1200ms next-offer delay after a C1 join', async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const { factory } = createFakePeerFactory();
      const { compressSdp } = await import('../src/protocol/sdpCodec');
      const answerSdp =
        [
          'v=0',
          'o=- 1 2 IN IP4 127.0.0.1',
          's=-',
          't=0 0',
          'a=group:BUNDLE 0',
          'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
          'c=IN IP4 0.0.0.0',
          'a=ice-ufrag:AbCd1234',
          'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
          'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
          'a=setup:active',
          'a=mid:0',
          'a=sctp-port:5000',
          'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
          'a=end-of-candidates',
        ].join('\r\n') + '\r\n';
      const realAnswer = compressSdp({ type: 'answer', sdp: answerSdp });
      const realOffer = compressSdp({ type: 'offer', sdp: answerSdp.replace('active', 'actpass') });

      const origCreate = factory.create;
      factory.create = (cb) => {
        const p = origCreate(cb) as FakePeer;
        p.answerToken = realAnswer;
        return p;
      };

      // Omit nextOfferDelayMs to exercise default 1200ms queue window
      const host = new HostController(createInitialRoom('Host'), {
        storage,
        peers: factory,
        getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      });
      const roomId = host.getViewSnapshot().state.roomId;
      await host.prepareLobbyJoinQr();
      expect(host.getViewSnapshot().lobbyJoinQr.ready).toBe(true);
      expect(host.getViewSnapshot().lobbyJoinQr.offerGeneration).toBe(1);

      const p1 = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
      p1.setPendingOffer({ token: realOffer, roomId });
      p1.updateSeatDraft(0, { name: 'Phone1' });
      const r1 = await p1.joinUnified();
      expect(await host.ingestReturnOrClientQr(r1!.value)).toBeNull();

      // Immediately after C1 ingest and at 1199ms, Join QR must stay unready (not expose Sync QR)
      expect(host.getViewSnapshot().lobbyJoinQr.ready).toBe(false);
      expect(host.getViewSnapshot().lobbyJoinQr.hasWebRtcOffer).toBe(false);
      vi.advanceTimersByTime(1199);
      expect(host.getViewSnapshot().lobbyJoinQr.ready).toBe(false);

      // Once 1200ms elapses, replacement offer generates and becomes ready
      await vi.advanceTimersByTimeAsync(1);
      expect(host.getViewSnapshot().lobbyJoinQr.ready).toBe(true);
      expect(host.getViewSnapshot().lobbyJoinQr.hasWebRtcOffer).toBe(true);
      expect(host.getViewSnapshot().lobbyJoinQr.offerGeneration).toBe(2);

      host.dispose();
      p1.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('syncs profile name/color bidirectionally in Lobby and reconciles rejected UPDATE_PROFILE', async () => {
    const storage1 = createMemoryStorage();
    const storage2 = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();
    const { compressSdp } = await import('../src/protocol/sdpCodec');
    const answerSdp =
      [
        'v=0',
        'o=- 1 2 IN IP4 127.0.0.1',
        's=-',
        't=0 0',
        'a=group:BUNDLE 0',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'c=IN IP4 0.0.0.0',
        'a=ice-ufrag:AbCd1234',
        'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
        'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
        'a=setup:active',
        'a=mid:0',
        'a=sctp-port:5000',
        'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
        'a=end-of-candidates',
      ].join('\r\n') + '\r\n';
    const realAnswer = compressSdp({ type: 'answer', sdp: answerSdp });
    const realOffer = compressSdp({ type: 'offer', sdp: answerSdp.replace('active', 'actpass') });

    const origCreate = factory.create;
    factory.create = (cb) => {
      const p = origCreate(cb) as FakePeer;
      p.answerToken = realAnswer;
      return p;
    };

    const host = new HostController(createInitialRoom('Host', '#38bdf8'), {
      storage: createMemoryStorage(),
      peers: factory,
      getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
      nextOfferDelayMs: 0,
    });
    const roomId = host.getViewSnapshot().state.roomId;
    await host.prepareLobbyJoinQr();
    const hostPeer1 = peers[peers.length - 1]!;

    const p1 = new PlayerController(createDefaultPlayerSession(undefined, storage1), {
      storage: storage1,
      peers: factory,
    });
    p1.setPendingOffer({ token: realOffer, roomId });
    p1.updateSeatDraft(0, { name: 'Alice', color: '#f59e0b' });
    const r1 = await p1.joinUnified();
    const p1ClientPeer = peers[peers.length - 1]!;
    expect(await host.ingestReturnOrClientQr(r1!.value)).toBeNull();
    hostPeer1.simulateOpen();
    p1ClientPeer.simulateOpen();

    // Wire bidirectional live DataChannel delivery
    const flushSnapshots = (fromHost: FakePeer, toClient: FakePeer) => {
      const last = fromHost.sent[fromHost.sent.length - 1];
      if (last) toClient.simulateMessage(last as import('../src/engine/types').HostSnapshot);
    };
    const hostPeer2 = peers[peers.length - 1]!;

    // Phone 2 joins with Alice's color -> Host auto-adjusts & Phone 2 Lobby reflects assigned color
    const p2 = new PlayerController(createDefaultPlayerSession(undefined, storage2), {
      storage: storage2,
      peers: factory,
    });
    p2.setPendingOffer({ token: realOffer, roomId });
    p2.updateSeatDraft(0, { name: 'Bob', color: '#f59e0b' });
    const r2 = await p2.joinUnified();
    const p2ClientPeer = peers[peers.length - 1]!;
    expect(await host.ingestReturnOrClientQr(r2!.value)).toBeNull();
    hostPeer2.simulateOpen();
    p2ClientPeer.simulateOpen();
    flushSnapshots(hostPeer2, p2ClientPeer);
    flushSnapshots(hostPeer1, p1ClientPeer);

    const hostBob = host.getViewSnapshot().state.players.find((p) => p.name === 'Bob')!;
    expect(hostBob.color.toLowerCase()).not.toBe('#f59e0b');
    expect(p2.getViewSnapshot().ownedSeats[0]!.color).toBe(hostBob.color);

    // Host edits Bob's name & color in Lobby -> Bob's Lobby ownedSeats & session.seats update immediately
    expect(host.updatePlayerProfile(hostBob.id, { name: 'Bobby', color: '#84cc16' })).toBeNull();
    flushSnapshots(hostPeer2, p2ClientPeer);
    flushSnapshots(hostPeer1, p1ClientPeer);
    expect(p2.getViewSnapshot().ownedSeats[0]!.name).toBe('Bobby');
    expect(p2.getViewSnapshot().ownedSeats[0]!.color).toBe('#84cc16');
    expect(p2.getViewSnapshot().session.seats[0]!.name).toBe('Bobby');

    // Phone 1 sends stale conflicting UPDATE_PROFILE -> Host rejects & sends authoritative snapshot back
    const aliceId = p1.getViewSnapshot().ownedSeats[0]!.id;
    const prevSent = hostPeer1.sent.length;
    hostPeer1.simulateMessage({
      v: 1,
      roomId,
      deviceId: p1.getViewSnapshot().session.deviceId,
      seq: 99,
      authToken: p1.getViewSnapshot().session.authToken,
      type: 'UPDATE_PROFILE',
      players: [{ id: aliceId, name: 'AliceBad', color: '#84cc16' }],
    });
    expect(hostPeer1.sent.length).toBeGreaterThan(prevSent);
    // Simulate optimistic local color drift on p1 (stale snapshot) before receiving Host's authoritative same-rev snapshot
    const curP1 = p1.getViewSnapshot().session;
    p1ClientPeer.simulateMessage({
      ...curP1.snapshot!,
      players: curP1.snapshot!.players.map((pl) =>
        pl.id === aliceId ? { ...pl, name: 'AliceBad', color: '#84cc16' } : pl,
      ),
    });
    expect(p1.getViewSnapshot().ownedSeats[0]!.name).toBe('AliceBad');
    p1ClientPeer.simulateMessage(
      hostPeer1.sent[hostPeer1.sent.length - 1] as import('../src/engine/types').HostSnapshot,
    );
    expect(p1.getViewSnapshot().ownedSeats[0]!.name).toBe('Alice');
    expect(p1.getViewSnapshot().ownedSeats[0]!.color).toBe('#f59e0b');
    expect(p1.getViewSnapshot().banner?.kind).toBe('warn');

    // If send() fails while connection still reports open, fallback QR uses kind: 'rpc' (not auto-closed join_return)
    const origSend = p1ClientPeer.send.bind(p1ClientPeer);
    let fallbackRes: ReturnType<typeof p1.updateOwnedProfiles>;
    p1ClientPeer.send = () => false;
    try {
      fallbackRes = p1.updateOwnedProfiles([{ id: aliceId, name: 'Alice2', color: '#a78bfa' }]);
    } finally {
      p1ClientPeer.send = origSend;
    }
    expect(fallbackRes.error).toBeNull();
    expect(fallbackRes.qr?.kind).toBe('rpc');

    host.dispose();
    p1.dispose();
    p2.dispose();
  });

  it('detects stale Join QR scans instantly via ou tag without consuming Join QR #2', async () => {
    const { compressSdp, extractSdpUfrag, decompressSdp } = await import('../src/protocol/sdpCodec');
    const { clearDiagnostics, getLatestDiagnosis } = await import('../src/protocol/diagnostics');
    const storage1 = createMemoryStorage();
    const storage2 = createMemoryStorage();
    const storageHost = createMemoryStorage();
    const { factory, peers } = createFakePeerFactory();

    const fp = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';
    const makeSdp = (setup: string, ufrag: string) =>
      [
        'v=0',
        'o=- 1 2 IN IP4 127.0.0.1',
        's=-',
        't=0 0',
        'a=group:BUNDLE 0',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'c=IN IP4 0.0.0.0',
        `a=ice-ufrag:${ufrag}`,
        'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
        `a=fingerprint:sha-256 ${fp}`,
        `a=setup:${setup}`,
        'a=mid:0',
        'a=sctp-port:5000',
        'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
        'a=end-of-candidates',
      ].join('\r\n') + '\r\n';

    const offer1 = compressSdp({ type: 'offer', sdp: makeSdp('actpass', 'OfferOne1') });
    const offer2 = compressSdp({ type: 'offer', sdp: makeSdp('actpass', 'OfferTwo2') });
    const hostOffers = [offer1, offer2];
    let hostOfferIdx = 0;

    const hostFactory: PeerFactory = {
      isSupported: () => true,
      create: (cb) => {
        const p = factory.create(cb) as FakePeer;
        const tok = hostOffers[hostOfferIdx++] ?? offer2;
        p.offerToken = tok;
        return p;
      },
    };
    const makePlayerFactory = (ansUfrag: string): { factory: PeerFactory; peers: FakePeer[] } => {
      const localPeers: FakePeer[] = [];
      return {
        peers: localPeers,
        factory: {
          isSupported: () => true,
          create: (cb) => {
            const p = new FakePeer(cb);
            p.acceptOfferAndCreateAnswer = async (tok: string) => {
              const u = extractSdpUfrag(decompressSdp(tok).sdp ?? '') ?? undefined;
              return compressSdp({ type: 'answer', sdp: makeSdp('active', ansUfrag) }, u);
            };
            localPeers.push(p);
            return p;
          },
        },
      };
    };

    clearDiagnostics();
    const host = new HostController(createInitialRoom('Host'), {
      storage: storageHost,
      peers: hostFactory,
      nextOfferDelayMs: 0,
      getBaseUrl: () => 'https://pgrm.github.io/confidence-board/',
    });
    const roomId = host.getViewSnapshot().state.roomId;
    await host.prepareLobbyJoinQr();
    expect(host.getViewSnapshot().lobbyJoinQr.offerGeneration).toBe(1);
    const hostPeer1 = peers[0]!;

    // Both Phone1 and Phone2 scan Join QR #1 before Host scans either back
    const p1f = makePlayerFactory('AnsOne111');
    const p2f = makePlayerFactory('AnsTwo222');
    const p1 = new PlayerController(createDefaultPlayerSession(), { storage: storage1, peers: p1f.factory });
    const p2 = new PlayerController(createDefaultPlayerSession(), { storage: storage2, peers: p2f.factory });
    p1.setPendingOffer({ token: offer1, roomId });
    p1.updateSeatDraft(0, { name: 'Phone1' });
    const r1 = await p1.joinUnified();

    p2.setPendingOffer({ token: offer1, roomId });
    p2.updateSeatDraft(0, { name: 'Phone2' });
    const r2 = await p2.joinUnified();

    // Phone1 scans back first -> consumes Join QR #1, connects live, Host rotates to Join QR #2
    expect(await host.ingestReturnOrClientQr(r1!.value)).toBeNull();
    hostPeer1.simulateOpen();
    await Promise.resolve();
    const hostPeer2 = peers[1]!;
    expect(host.getViewSnapshot().lobbyJoinQr.offerGeneration).toBe(2);
    expect(host.getViewSnapshot().lobbyJoinQr.ready).toBe(true);
    expect(hostPeer2.closed).toBe(false);

    // Phone2 sends stale Return QR from Join QR #1 -> instant OFFER_EXPIRED_OR_USED, Join QR #2 preserved!
    expect(await host.ingestReturnOrClientQr(r2!.value)).toBeNull();
    expect(getLatestDiagnosis()?.code).toBe('OFFER_EXPIRED_OR_USED');
    expect(host.getViewSnapshot().banner?.text).toContain('Join QR #1');
    expect(host.getViewSnapshot().banner?.text).toContain('Phone1');
    expect(host.getViewSnapshot().banner?.text).toContain('Connect Wi-Fi');
    expect(host.getViewSnapshot().banner?.text).toContain('Join QR #2');
    expect(host.getViewSnapshot().lobbyJoinQr.offerGeneration).toBe(2);
    expect(host.getViewSnapshot().lobbyJoinQr.ready).toBe(true);
    expect(hostPeer2.closed).toBe(false);
    expect(host.getViewSnapshot().state.players.some((pl) => pl.name === 'Phone2')).toBe(true);

    // Direct acceptPairingAnswer also rejects stale Answer without closing Join QR #2
    const staleAnsOnly = compressSdp({ type: 'answer', sdp: makeSdp('active', 'AnsStale') }, 'OfferOne1');
    const directErr = await host.acceptPairingAnswer(staleAnsOnly);
    expect(directErr).toContain('Join QR #1');
    expect(hostPeer2.closed).toBe(false);

    // Phone2 now scans Join QR #2, sends JOIN_DEVICE over the open WebRTC channel, and connects live while Phone1 stays connected
    expect(await p2.acceptOfferQr(offer2)).toBeNull();
    const freshAns2 = p2.getViewSnapshot().answerQrToken!;
    expect(await host.acceptPairingAnswer(freshAns2)).toBeNull();
    hostPeer2.simulateOpen();
    const p2Sess = p2.getViewSnapshot().session;
    hostPeer2.simulateMessage({
      v: 1,
      roomId,
      deviceId: p2Sess.deviceId,
      seq: 2,
      authToken: p2Sess.authToken,
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Phone2',
      players: p2Sess.seats,
    });
    expect(hostPeer1.closed).toBe(false);
    expect(hostPeer1.isOpen).toBe(true);
    expect(hostPeer2.isOpen).toBe(true);
    const dev1 = host.getViewSnapshot().state.players.find((pl) => pl.name === 'Phone1')!.deviceId;
    const dev2 = host.getViewSnapshot().state.players.find((pl) => pl.name === 'Phone2')!.deviceId;
    expect(host.getViewSnapshot().state.devices[dev1]!.transport).toBe('webrtc');
    expect(host.getViewSnapshot().state.devices[dev1]!.connected).toBe(true);
    expect(host.getViewSnapshot().state.devices[dev2]!.transport).toBe('webrtc');
    expect(host.getViewSnapshot().state.devices[dev2]!.connected).toBe(true);

    host.dispose();
    p1.dispose();
    p2.dispose();
  });

  it('regenerates pre-registration Join/Return QR on profile edit and keeps profile QR separate from pick QR', async () => {
    const { compressSdp } = await import('../src/protocol/sdpCodec');
    const { decodeCombinedReturnQr, decodeRpcQr, isClientRpc } = await import('../src/protocol/qrCodec');
    const fp = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';
    const makeSdp = (setup: string, ufrag: string) =>
      [
        'v=0',
        'o=- 1 2 IN IP4 127.0.0.1',
        's=-',
        't=0 0',
        'a=group:BUNDLE 0',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'c=IN IP4 0.0.0.0',
        `a=ice-ufrag:${ufrag}`,
        'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
        `a=fingerprint:sha-256 ${fp}`,
        `a=setup:${setup}`,
        'a=mid:0',
        'a=sctp-port:5000',
        'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
        'a=end-of-candidates',
      ].join('\r\n') + '\r\n';
    const offerToken = compressSdp({ type: 'offer', sdp: makeSdp('actpass', 'PreRegOff1') });
    const answerToken = compressSdp({ type: 'answer', sdp: makeSdp('active', 'PreRegAns1') }, 'PreRegOff1');

    // 1. Pre-registration edit after joinUnified() regenerates C1: combined Return QR preserving answerToken
    const storage1 = createMemoryStorage();
    const { factory } = createFakePeerFactory();
    const origCreate = factory.create;
    factory.create = (cb) => {
      const p = origCreate(cb) as FakePeer;
      p.answerToken = answerToken;
      return p;
    };
    const p1 = new PlayerController(createDefaultPlayerSession(), { storage: storage1, peers: factory });
    p1.setPendingOffer({ token: offerToken, roomId: 'ROOM99' });
    p1.updateSeatDraft(0, { name: 'Orig', color: '#f59e0b' });
    const joinQr = await p1.joinUnified();
    expect(joinQr?.value.startsWith('C1:')).toBe(true);
    const seatId = p1.getViewSnapshot().ownedSeats[0]!.id;

    const editRes = p1.updateOwnedProfiles([{ id: seatId, name: 'Renamed', color: '#a78bfa' }]);
    expect(editRes.error).toBeNull();
    expect(editRes.qr?.kind).toBe('join_return');
    const decodedC1 = decodeCombinedReturnQr(editRes.qr!.value);
    expect(decodedC1).not.toBeNull();
    expect(decodedC1!.answerToken).toBe(answerToken);
    expect(decodedC1!.joinRpc.type).toBe('JOIN_DEVICE');
    expect(decodedC1!.joinRpc.profileUpdate).toBe(true);
    expect(decodedC1!.joinRpc.players[0]).toMatchObject({ id: seatId, name: 'Renamed', color: '#a78bfa' });
    expect(p1.getViewSnapshot().lastBatchQr?.value).toBe(editRes.qr!.value);
    expect(p1.getViewSnapshot().lastProfileQr).toBeNull();
    p1.dispose();

    // 2. Pre-registration edit after offline joinViaQr() emits updated E1: JOIN_DEVICE QR
    const storage2 = createMemoryStorage();
    const p2 = new PlayerController(createDefaultPlayerSession(), { storage: storage2, peers: factory });
    p2.setRoomId('ROOM88');
    p2.updateSeatDraft(0, { name: 'OfflineA', color: '#f59e0b' });
    p2.joinViaQr();
    const p2Seat = p2.getViewSnapshot().ownedSeats[0]!.id;
    const p2Edit = p2.updateOwnedProfiles([{ id: p2Seat, name: 'OfflineB', color: '#10b981' }]);
    expect(p2Edit.error).toBeNull();
    expect(p2Edit.qr?.kind).toBe('join_return');
    const decodedJoin = decodeRpcQr(p2Edit.qr!.value);
    expect(isClientRpc(decodedJoin)).toBe(true);
    if (isClientRpc(decodedJoin) && decodedJoin.type === 'JOIN_DEVICE') {
      expect(decodedJoin.profileUpdate).toBe(true);
      expect(decodedJoin.players[0]).toMatchObject({ id: p2Seat, name: 'OfflineB', color: '#10b981' });
    } else {
      throw new Error('Expected JOIN_DEVICE RPC');
    }
    p2.dispose();

    // 3. After registration & locking a bet, profile edit populates lastProfileQr without overwriting lastBatchQr
    const storage3 = createMemoryStorage();
    let room = createInitialRoom('Host');
    const p3 = new PlayerController(createDefaultPlayerSession(), { storage: storage3, peers: factory });
    p3.setRoomId(room.roomId);
    p3.updateSeatDraft(0, { name: 'Carol', color: '#f59e0b' });
    const p3Sess = p3.getViewSnapshot().session;
    p3.joinViaQr();
    room = applyClientRpc(room, {
      v: 1,
      roomId: room.roomId,
      deviceId: p3Sess.deviceId,
      seq: 1,
      authToken: p3Sess.authToken,
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Carol',
      players: p3Sess.seats,
    }).state;
    room = startGame(room);
    room = selectRoundMode(room, 'true_false');
    expect(p3.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(room)))).toBeNull();

    const p3Seat = p3.getViewSnapshot().ownedSeats[0]!.id;
    const betQr = p3.recordBet({ playerId: p3Seat, choice: 'TRUE', token: 5 });
    expect(betQr).not.toBeNull();
    const betQrValue = p3.getViewSnapshot().lastBatchQr!.value;

    const profRes = p3.updateOwnedProfiles([{ id: p3Seat, name: 'Carolina', color: '#10b981' }]);
    expect(profRes.error).toBeNull();
    expect(profRes.qr?.kind).toBe('rpc');
    expect(p3.getViewSnapshot().lastProfileQr?.value).toBe(profRes.qr!.value);
    expect(p3.getViewSnapshot().lastBatchQr?.value).toBe(betQrValue);

    // Unrelated snapshot (still showing Carol/#f59e0b) must RETAIN lastProfileQr
    const unrelatedSnap = buildHostSnapshot(room);
    expect(p3.ingestHostSyncQr(encodeRpcQr(unrelatedSnap))).toBeNull();
    expect(p3.getViewSnapshot().lastProfileQr?.value).toBe(profRes.qr!.value);

    // Snapshot confirming Carolina/#10b981 clears lastProfileQr
    const decodedProf = decodeRpcQr(profRes.qr!.value);
    if (!isClientRpc(decodedProf)) throw new Error('Expected ClientRpc');
    const confirmedRoom = applyClientRpc(room, decodedProf).state;
    expect(p3.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(confirmedRoom)))).toBeNull();
    expect(p3.getViewSnapshot().lastProfileQr).toBeNull();
    p3.dispose();

    // 4. Shared 2-seat single-seat update sends ONLY that seat and blocks sibling color collision
    const storage4 = createMemoryStorage();
    let sharedRoom = createInitialRoom('Host');
    const p4 = new PlayerController(createDefaultPlayerSession(), { storage: storage4, peers: factory });
    p4.setRoomId(sharedRoom.roomId);
    p4.updateSeatDraft(0, { name: 'One', color: '#f59e0b' });
    p4.addSeatDraft();
    p4.updateSeatDraft(1, { name: 'Two', color: '#10b981' });
    const joinQr4 = p4.joinViaQr();
    expect(joinQr4).not.toBeNull();
    const decodedJoin4 = decodeRpcQr(joinQr4!.value);
    if (!isClientRpc(decodedJoin4)) throw new Error('Expected ClientRpc');
    const joinRes4 = applyClientRpc(sharedRoom, decodedJoin4);
    expect(joinRes4.accepted).toBe(true);
    sharedRoom = joinRes4.state;
    expect(p4.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(sharedRoom)))).toBeNull();
    const s1 = p4.getViewSnapshot().ownedSeats[0]!.id;
    expect(p4.updateOwnedProfiles([{ id: s1, name: 'OneX', color: '#10b981' }]).error).toContain('Two');
    const singleOk = p4.updateOwnedProfiles([{ id: s1, name: 'OneX', color: '#a78bfa' }]);
    expect(singleOk.error).toBeNull();
    const decodedSingle = decodeRpcQr(singleOk.qr!.value);
    if (isClientRpc(decodedSingle) && decodedSingle.type === 'UPDATE_PROFILE') {
      expect(decodedSingle.players).toEqual([{ id: s1, name: 'OneX', color: '#a78bfa' }]);
    } else {
      throw new Error('Expected UPDATE_PROFILE RPC');
    }
    p4.dispose();
  });

  it('merges unconfirmed offline multi-seat profile edits, checks pending colors, and regenerates on partial seat takeover', () => {
    const storage = createMemoryStorage();
    const { factory } = createFakePeerFactory();
    let room = createInitialRoom('Host');
    const p = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    p.setRoomId(room.roomId);
    p.updateSeatDraft(0, { name: 'One', color: '#f59e0b' });
    p.addSeatDraft();
    p.updateSeatDraft(1, { name: 'Two', color: '#10b981' });
    const joinQr = p.joinViaQr()!;
    const decodedJoin = decodeRpcQr(joinQr.value);
    if (!isClientRpc(decodedJoin)) throw new Error('Expected JOIN_DEVICE');
    room = applyClientRpc(room, decodedJoin).state;
    expect(p.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(room)))).toBeNull();
    const [s1, s2] = p.getViewSnapshot().ownedSeats.map((s) => s.id) as [string, string];

    // Edit One -> OneA/#a78bfa (leave QR unscanned)
    const edit1 = p.updateOwnedProfiles([{ id: s1, name: 'OneA', color: '#a78bfa' }]);
    expect(edit1.error).toBeNull();
    // Unrelated Host sync reverts local display snapshot, but pending #a78bfa stays reserved
    expect(p.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(room)))).toBeNull();
    expect(p.updateOwnedProfiles([{ id: s2, name: 'TwoB', color: '#a78bfa' }]).error).toContain(
      'OneA',
    );

    // Edit Two -> TwoB/#eab308; lastProfileQr must contain BOTH OneA and TwoB
    const edit2 = p.updateOwnedProfiles([{ id: s2, name: 'TwoB', color: '#eab308' }]);
    expect(edit2.error).toBeNull();
    const mergedRpc = decodeRpcQr(p.getViewSnapshot().lastProfileQr!.value);
    if (isClientRpc(mergedRpc) && mergedRpc.type === 'UPDATE_PROFILE') {
      expect(mergedRpc.players).toEqual([
        { id: s1, name: 'OneA', color: '#a78bfa' },
        { id: s2, name: 'TwoB', color: '#eab308' },
      ]);
      const applied = applyClientRpc(room, mergedRpc);
      expect(applied.accepted).toBe(true);
      room = applied.state;
      expect(p.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(room)))).toBeNull();
      expect(p.getViewSnapshot().lastProfileQr).toBeNull();
    } else {
      throw new Error('Expected merged UPDATE_PROFILE RPC');
    }

    // Partial seat takeover while both seats have unscanned pending edits regenerates QR for surviving seat ONLY
    expect(p.updateOwnedProfiles([{ id: s1, name: 'OneC', color: '#a78bfa' }]).error).toBeNull();
    expect(p.updateOwnedProfiles([{ id: s2, name: 'TwoC', color: '#eab308' }]).error).toBeNull();
    const takenOver = takeOverPlayerOnHost(room, s1);
    expect(p.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(takenOver)))).toBeNull();
    const regenQr = p.getViewSnapshot().lastProfileQr;
    expect(regenQr).not.toBeNull();
    const decodedRegen = decodeRpcQr(regenQr!.value);
    if (isClientRpc(decodedRegen) && decodedRegen.type === 'UPDATE_PROFILE') {
      expect(decodedRegen.players).toEqual([{ id: s2, name: 'TwoC', color: '#eab308' }]);
      // Applying regenerated QR followed by another edit must use a strictly newer seq (K_LEsTY)
      const appliedRegen = applyClientRpc(takenOver, decodedRegen);
      expect(appliedRegen.accepted).toBe(true);
      const nextEdit = p.updateOwnedProfiles([{ id: s2, name: 'TwoD', color: '#f43f5e' }]);
      expect(nextEdit.error).toBeNull();
      const decodedNext = decodeRpcQr(nextEdit.qr!.value);
      if (isClientRpc(decodedNext) && decodedNext.type === 'UPDATE_PROFILE') {
        expect(decodedNext.seq).toBeGreaterThan(decodedRegen.seq);
        const appliedNext = applyClientRpc(appliedRegen.state, decodedNext);
        expect(appliedNext.accepted).toBe(true);
        expect(appliedNext.duplicate).toBeUndefined();
        expect(appliedNext.state.players.find((pl) => pl.id === s2)).toMatchObject({
          name: 'TwoD',
          color: '#f43f5e',
        });
      } else {
        throw new Error('Expected follow-up UPDATE_PROFILE RPC');
      }
      expect(p.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(appliedRegen.state)))).toBeNull();
    } else {
      throw new Error('Expected regenerated UPDATE_PROFILE RPC');
    }
    p.dispose();

    // K_LEsTS + K_LEsTV: individual confirmed target pruning & validating retained targets against Host colors
    const storage2 = createMemoryStorage();
    let room2 = createInitialRoom('Host', '#38bdf8');
    const p2 = new PlayerController(createDefaultPlayerSession(), { storage: storage2, peers: factory });
    p2.setRoomId(room2.roomId);
    p2.updateSeatDraft(0, { name: 'A', color: '#f59e0b' });
    p2.addSeatDraft();
    p2.updateSeatDraft(1, { name: 'B', color: '#10b981' });
    const j2 = decodeRpcQr(p2.joinViaQr()!.value);
    if (!isClientRpc(j2)) throw new Error('Expected JOIN_DEVICE');
    room2 = applyClientRpc(room2, j2).state;
    expect(p2.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(room2)))).toBeNull();
    const [aId, bId] = p2.getViewSnapshot().ownedSeats.map((s) => s.id) as [string, string];

    // Queue pending edits for A (#a78bfa) and B (#eab308)
    expect(p2.updateOwnedProfiles([{ id: aId, name: 'ANew', color: '#a78bfa' }]).error).toBeNull();
    expect(p2.updateOwnedProfiles([{ id: bId, name: 'BNew', color: '#eab308' }]).error).toBeNull();
    // Host confirms A independently -> syncing prunes A and regenerates lastProfileQr with ONLY B
    const hostConfirmedA = {
      ...room2,
      rev: room2.rev + 1,
      players: room2.players.map((pl) =>
        pl.id === aId ? { ...pl, name: 'ANew', color: '#a78bfa' } : pl,
      ),
    };
    expect(p2.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(hostConfirmedA)))).toBeNull();
    const bOnlyQr = decodeRpcQr(p2.getViewSnapshot().lastProfileQr!.value);
    if (isClientRpc(bOnlyQr) && bOnlyQr.type === 'UPDATE_PROFILE') {
      expect(bOnlyQr.players).toEqual([{ id: bId, name: 'BNew', color: '#eab308' }]);
    } else {
      throw new Error('Expected B-only UPDATE_PROFILE QR after A confirmed');
    }

    // Host assigns B's pending #eab308 to Host before B's edit arrives -> next edit to A must reject stale pending B color
    const hostTookYellow = {
      ...hostConfirmedA,
      rev: hostConfirmedA.rev + 1,
      players: hostConfirmedA.players.map((pl) =>
        pl.id === hostConfirmedA.players[0]!.id ? { ...pl, color: '#eab308' } : pl,
      ),
    };
    expect(p2.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(hostTookYellow)))).toBeNull();
    const conflictRes = p2.updateOwnedProfiles([{ id: aId, name: 'ANew2', color: '#06b6d4' }]);
    expect(conflictRes.error).toContain('BNew');
    expect(conflictRes.qr).toBeUndefined();
    p2.dispose();
  });

  it('delivers pending pre-registration profile edit with profileUpdate=true when connecting via acceptOfferQr', async () => {
    const { compressSdp } = await import('../src/protocol/sdpCodec');
    const fp = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';
    const makeOffer = (ufrag: string) =>
      compressSdp({
        type: 'offer',
        sdp:
          [
            'v=0',
            'o=- 1 2 IN IP4 127.0.0.1',
            's=-',
            't=0 0',
            'a=group:BUNDLE 0',
            'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
            'c=IN IP4 0.0.0.0',
            `a=ice-ufrag:${ufrag}`,
            'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
            `a=fingerprint:sha-256 ${fp}`,
            'a=setup:actpass',
            'a=mid:0',
            'a=sctp-port:5000',
            'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
            'a=end-of-candidates',
          ].join('\r\n') + '\r\n',
      });

    const storage = createMemoryStorage();
    const { peers, factory } = createFakePeerFactory();
    let room = createInitialRoom('Host');
    const p = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    p.setRoomId(room.roomId);
    p.updateSeatDraft(0, { name: 'Before', color: '#f59e0b' });
    const joinQr = p.joinViaQr()!;
    const decodedJoin = decodeRpcQr(joinQr.value);
    if (!isClientRpc(decodedJoin)) throw new Error('Expected JOIN_DEVICE');
    room = applyClientRpc(room, decodedJoin).state;
    room = startGame(room);

    const seatId = p.getViewSnapshot().ownedSeats[0]!.id;
    const editRes = p.updateOwnedProfiles([{ id: seatId, name: 'Edited', color: '#a78bfa' }]);
    expect(editRes.qr?.kind).toBe('join_return');

    // Connect over Live Wi-Fi via acceptOfferQr() -> sent JOIN_DEVICE must carry profileUpdate: true
    expect(await p.acceptOfferQr(makeOffer('OfferLive1'), room.roomId)).toBeNull();
    peers[0]!.simulateOpen();
    const firstJoin = peers[0]!.sent[0] as { type: string; profileUpdate?: boolean; players: Array<{ name: string; color: string }> };
    expect(firstJoin.type).toBe('JOIN_DEVICE');
    expect(firstJoin.profileUpdate).toBe(true);
    expect(firstJoin.players[0]).toMatchObject({ name: 'Edited', color: '#a78bfa' });
    const applied = applyClientRpc(room, firstJoin as Parameters<typeof applyClientRpc>[1]);
    expect(applied.accepted).toBe(true);
    room = applied.state;
    peers[0]!.simulateMessage(buildHostSnapshot(room));
    expect(p.getViewSnapshot().ownedSeats[0]).toMatchObject({ name: 'Edited', color: '#a78bfa' });

    // Subsequent ordinary WebRTC reconnect must NOT set profileUpdate
    peers[0]!.simulateStatus('closed');
    expect(await p.acceptOfferQr(makeOffer('OfferLive2'), room.roomId)).toBeNull();
    peers[1]!.simulateOpen();
    const reconnectJoin = peers[1]!.sent[0] as { type: string; profileUpdate?: boolean };
    expect(reconnectJoin.type).toBe('JOIN_DEVICE');
    expect(reconnectJoin.profileUpdate).toBeUndefined();
    p.dispose();
  });

  it('retains profile update retry QR after live WebRTC enqueue until Host snapshot confirms it', async () => {
    const { compressSdp } = await import('../src/protocol/sdpCodec');
    const fp = '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';
    const offerToken = compressSdp({
      type: 'offer',
      sdp:
        [
          'v=0',
          'o=- 1 2 IN IP4 127.0.0.1',
          's=-',
          't=0 0',
          'a=group:BUNDLE 0',
          'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
          'c=IN IP4 0.0.0.0',
          'a=ice-ufrag:RetryUfrag1',
          'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
          `a=fingerprint:sha-256 ${fp}`,
          'a=setup:actpass',
          'a=mid:0',
          'a=sctp-port:5000',
          'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
          'a=end-of-candidates',
        ].join('\r\n') + '\r\n',
    });

    const storage = createMemoryStorage();
    const { peers, factory } = createFakePeerFactory();
    let room = createInitialRoom('Host');
    const p = new PlayerController(createDefaultPlayerSession(), { storage, peers: factory });
    p.setRoomId(room.roomId);
    p.updateSeatDraft(0, { name: 'Before', color: '#f59e0b' });
    expect(await p.acceptOfferQr(offerToken, room.roomId)).toBeNull();
    peers[0]!.simulateOpen();
    const joinMsg = peers[0]!.sent[0] as Parameters<typeof applyClientRpc>[1];
    const joined = applyClientRpc(room, joinMsg);
    expect(joined.accepted).toBe(true);
    room = joined.state;
    peers[0]!.simulateMessage(buildHostSnapshot(room));

    const seatId = p.getViewSnapshot().ownedSeats[0]!.id;
    // Live send succeeds locally (enqueued) but Host never receives it
    const res = p.updateOwnedProfiles([{ id: seatId, name: 'After', color: '#a78bfa' }]);
    expect(res.error).toBeNull();
    expect(res.qr).toBeUndefined();
    const sentRpc = peers[0]!.sent[1];
    const retryQr = p.getViewSnapshot().lastProfileQr;
    expect(retryQr).not.toBeNull();
    expect(retryQr?.kind).toBe('rpc');
    const decodedRetry = decodeRpcQr(retryQr!.value);
    expect(decodedRetry).toEqual(sentRpc);

    // Drop connection and sync stale/same-rev Host snapshot showing old profile -> retry QR stays retained
    peers[0]!.simulateStatus('closed');
    expect(p.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(room)))).toBeNull();
    expect(p.getViewSnapshot().lastProfileQr?.value).toBe(retryQr!.value);

    // Apply retained retry QR on Host and ingest confirming snapshot -> clears retry QR and updates seat
    if (!isClientRpc(decodedRetry)) throw new Error('Expected UPDATE_PROFILE RPC');
    const confirmed = applyClientRpc(room, decodedRetry);
    expect(confirmed.accepted).toBe(true);
    room = confirmed.state;
    expect(p.ingestHostSyncQr(encodeRpcQr(buildHostSnapshot(room)))).toBeNull();
    expect(p.getViewSnapshot().lastProfileQr).toBeNull();
    expect(p.getViewSnapshot().ownedSeats[0]).toMatchObject({ name: 'After', color: '#a78bfa' });
    p.dispose();
  });

  it('AsyncAttemptGuard invalidates superseded generations and tracks disposal', () => {
    const g = new AsyncAttemptGuard();
    const g1 = g.begin();
    expect(g.isCurrent(g1)).toBe(true);
    const g2 = g.begin();
    expect(g.isCurrent(g1)).toBe(false);
    expect(g.isCurrent(g2)).toBe(true);
    g.invalidate();
    expect(g.isCurrent(g2)).toBe(false);
    const g3 = g.begin();
    g.deactivate();
    expect(g.isDisposed()).toBe(true);
    expect(g.isCurrent(g3)).toBe(false);
    g.activate();
    expect(g.isDisposed()).toBe(false);
    expect(g.isCurrent(g3)).toBe(false);
  });

  it('caps HostPeerPool pendingSlots to prevent unbounded WebRTC peer accumulation', async () => {
    const storage = createMemoryStorage();
    const createdPeers: FakePeer[] = [];
    const factory: PeerFactory = {
      isSupported: () => true,
      create: (callbacks) => {
        const p = new FakePeer(callbacks);
        p.offerToken = `W1:OFFER_${createdPeers.length}`;
        createdPeers.push(p);
        return p;
      },
    };
    const host = new HostController(createInitialRoom('Host'), { storage, peers: factory });
    const internal = (
      host as unknown as {
        peerPool: {
          pendingSlots: Map<
            string,
            { slotId: string; peer: PeerLike; boundDeviceId: string | null; offerToken: string; step: 'show_offer' }
          >;
        };
      }
    ).peerPool;
    for (let i = 0; i < 18; i++) {
      const p = new FakePeer({});
      createdPeers.push(p);
      internal.pendingSlots.set(`stale_${i}`, {
        slotId: `stale_${i}`,
        peer: p,
        boundDeviceId: null,
        offerToken: `W1:STALE_${i}`,
        step: 'show_offer',
      });
    }
    await host.prepareLobbyJoinQr(true);
    expect(internal.pendingSlots.size).toBeLessThanOrEqual(16);
    const closedCount = createdPeers.filter((p) => p.closed).length;
    expect(closedCount).toBeGreaterThanOrEqual(3);
    host.dispose();
  });

  it('evicts unbound pendingSlots before bound ones and falls back to oldest bound slot when all are bound', async () => {
    const storage = createMemoryStorage();
    const createdPeers: FakePeer[] = [];
    const factory: PeerFactory = {
      isSupported: () => true,
      create: (callbacks) => {
        const p = new FakePeer(callbacks);
        p.offerToken = `W1:OFFER_${createdPeers.length}`;
        createdPeers.push(p);
        return p;
      },
    };
    const host = new HostController(createInitialRoom('Host'), { storage, peers: factory });
    const internal = (
      host as unknown as {
        peerPool: {
          pendingSlots: Map<
            string,
            { slotId: string; peer: PeerLike; boundDeviceId: string | null; offerToken: string; step: 'show_offer' }
          >;
        };
      }
    ).peerPool;

    // Case 1: bound slot is oldest, unbound slot is newer -> unbound slot is evicted first
    const boundPeer = new FakePeer({});
    internal.pendingSlots.set('bound_first', {
      slotId: 'bound_first',
      peer: boundPeer,
      boundDeviceId: 'd_bound_first',
      offerToken: 'W1:BOUND_FIRST',
      step: 'show_offer',
    });
    for (let i = 0; i < 14; i++) {
      internal.pendingSlots.set(`bound_${i}`, {
        slotId: `bound_${i}`,
        peer: new FakePeer({}),
        boundDeviceId: `d_bound_${i}`,
        offerToken: `W1:BOUND_${i}`,
        step: 'show_offer',
      });
    }
    const unboundPeer = new FakePeer({});
    internal.pendingSlots.set('unbound_last', {
      slotId: 'unbound_last',
      peer: unboundPeer,
      boundDeviceId: null,
      offerToken: 'W1:UNBOUND_LAST',
      step: 'show_offer',
    });
    await host.startWebRtcPairing(true);
    expect(internal.pendingSlots.size).toBe(16);
    expect(unboundPeer.closed).toBe(true);
    expect(internal.pendingSlots.has('unbound_last')).toBe(false);
    expect(boundPeer.closed).toBe(false);
    expect(internal.pendingSlots.has('bound_first')).toBe(true);

    // Case 2: all 16 remaining slots are bound -> falls back to evicting oldest bound slot
    host.cancelWebRtcPairing();
    const extraBoundPeer = new FakePeer({});
    internal.pendingSlots.set('bound_extra', {
      slotId: 'bound_extra',
      peer: extraBoundPeer,
      boundDeviceId: 'd_bound_extra',
      offerToken: 'W1:BOUND_EXTRA',
      step: 'show_offer',
    });
    expect(internal.pendingSlots.size).toBe(16);
    await host.startWebRtcPairing(true);
    expect(internal.pendingSlots.size).toBe(16);
    expect(boundPeer.closed).toBe(true);
    expect(internal.pendingSlots.has('bound_first')).toBe(false);
    expect(internal.pendingSlots.has('bound_0')).toBe(true);
    expect(extraBoundPeer.closed).toBe(false);
    host.dispose();
  });
});
