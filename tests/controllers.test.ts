import { describe, expect, it, vi } from 'vitest';
import {
  applyClientRpc,
  buildHostSnapshot,
  createInitialRoom,
  revealRound,
  selectRoundMode,
  startGame,
} from '../src/engine/reducer';
import { encodeRpcQr } from '../src/protocol/qrCodec';
import {
  loadHostStateResult,
  loadPlayerSessionResult,
  type StorageAdapter,
} from '../src/protocol/storage';
import type { LocalWebRtcCallbacks } from '../src/protocol/webrtc';
import type { PeerFactory, PeerLike } from '../src/session/deps';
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

  async acceptOfferAndCreateAnswer(): Promise<string> {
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
});
