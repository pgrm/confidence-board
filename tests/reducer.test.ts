import { describe, expect, it } from 'vitest';
import {
  addHostLocalPlayer,
  applyClientRpc,
  buildHostSnapshot,
  commitRoundAndAdvance,
  computeTableLeaderboard,
  createDisplayOnlyRoom,
  createInitialRoom,
  removeHostLocalPlayer,
  removePlayerInLobby,
  returnToTableLobby,
  revealRound,
  selectRoundMode,
  setDeviceTransport,
  startGame,
  startNextGame,
  submitHostLocalBets,
  takeOverPlayerOnHost,
  toggleFriendshipOverride,
} from '../src/engine/reducer';
import { DEFAULT_TOKEN_VALUES } from '../src/engine/types';
import { isValidRoomState, loadHostStateResult } from '../src/protocol/storage';

describe('room reducer & RPC engine', () => {
  it('supports shared multi-seat Player Device join in lobby and locks seats after Round 1', () => {
    let state = createInitialRoom('HostAlice');
    const joinRes = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_shared1',
      seq: 1,
      authToken: 'tok_shared1_123',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Bob & Carol Phone',
      players: [
        { id: 'p_bob', name: 'Bob', color: '#f59e0b' },
        { id: 'p_carol', name: 'Carol', color: '#10b981' },
      ],
    });

    expect(joinRes.accepted).toBe(true);
    state = joinRes.state;
    expect(state.players.map((p) => p.name)).toEqual(['HostAlice', 'Bob', 'Carol']);
    expect(state.devices['d_shared1']?.lockedSeats).toBe(false);

    // Start game -> locks seats on non-host devices
    state = startGame(state);
    expect(state.devices['d_shared1']?.lockedSeats).toBe(true);

    // Attempting to add a seat on the shared player phone mid-game is rejected
    const blockedJoin = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_shared1',
      seq: 2,
      authToken: 'tok_shared1_123',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Bob & Carol Phone',
      players: [
        { id: 'p_bob', name: 'Bob', color: '#f59e0b' },
        { id: 'p_carol', name: 'Carol', color: '#10b981' },
        { id: 'p_dave', name: 'Dave', color: '#f43f5e' },
      ],
    });
    expect(blockedJoin.accepted).toBe(false);

    // Host can STILL add local seats mid-game!
    state = addHostLocalPlayer(state, 'Dave');
    expect(state.players.map((p) => p.name)).toEqual(['HostAlice', 'Bob', 'Carol', 'Dave']);
  });

  it('processes batched multi-seat bets atomically and deduplicates replays', () => {
    let state = createInitialRoom('Alice');
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_pair',
      seq: 1,
      authToken: 'tok_pair_123456',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Shared Phone',
      players: [
        { id: 'p_b', name: 'Bob', color: '#f59e0b' },
        { id: 'p_c', name: 'Carol', color: '#10b981' },
      ],
    }).state;

    state = startGame(state);
    state = selectRoundMode(state, 'true_false');

    const betRpc = {
      v: 1 as const,
      roomId: state.roomId,
      deviceId: 'd_pair',
      round: 1,
      seq: 1,
      authToken: 'tok_pair_123456',
      type: 'SUBMIT_BETS' as const,
      entries: [
        { playerId: 'p_b', choice: 'TRUE', token: 9 },
        { playerId: 'p_c', choice: 'FALSE', token: 4 },
      ],
    };

    const first = applyClientRpc(state, betRpc);
    expect(first.accepted).toBe(true);
    expect(first.duplicate).toBeUndefined();
    state = first.state;

    // Duplicate replay (e.g., accidental second QR scan) is idempotently accepted
    const dup = applyClientRpc(state, betRpc);
    expect(dup.accepted).toBe(true);
    expect(dup.duplicate).toBe(true);

    // Snapshot MUST mask secret choices while phase === 'bet'
    const snap = buildHostSnapshot(state);
    expect(snap.lockedPlayerIds).toEqual(['p_b', 'p_c']);
    expect(snap.reveal).toBeNull();
    expect(JSON.stringify(snap)).not.toContain('TRUE');
    expect(JSON.stringify(snap)).not.toContain('FALSE');
  });

  it('rejects cross-device spoofing and reused tokens', () => {
    let state = createInitialRoom('Alice');
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_1',
      seq: 1,
      authToken: 'tok_d1_12345678',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Phone 1',
      players: [{ id: 'p_b', name: 'Bob', color: '#f59e0b' }],
    }).state;
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_2',
      seq: 1,
      authToken: 'tok_d2_12345678',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Phone 2',
      players: [{ id: 'p_c', name: 'Carol', color: '#10b981' }],
    }).state;

    state = startGame(state);
    state = selectRoundMode(state, 'true_false');

    // Phone 1 tries to submit for Carol
    const spoof = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_1',
      round: 1,
      seq: 1,
      authToken: 'tok_d1_12345678',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_c', choice: 'TRUE', token: 10 }],
    });
    expect(spoof.accepted).toBe(false);

    // Duplicate playerId in one batch rejected
    const dupSeat = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_1',
      round: 1,
      seq: 2,
      authToken: 'tok_d1_12345678',
      type: 'SUBMIT_BETS',
      entries: [
        { playerId: 'p_b', choice: 'TRUE', token: 9 },
        { playerId: 'p_b', choice: 'FALSE', token: 8 },
      ],
    });
    expect(dupSeat.accepted).toBe(false);

    // Invalid choice for True/False mode rejected
    const badChoice = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_1',
      round: 1,
      seq: 2,
      authToken: 'tok_d1_12345678',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_b', choice: 'Z', token: 9 }],
    });
    expect(badChoice.accepted).toBe(false);

    // Commit Round 1 with Bob using token 10
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_1',
      round: 1,
      seq: 1,
      authToken: 'tok_d1_12345678',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_b', choice: 'TRUE', token: 10 }],
    }).state;
    state = revealRound(state, 'TRUE');
    state = commitRoundAndAdvance(state);

    // Round 2: Bob tries to reuse token 10
    state = selectRoundMode(state, 'more_or_less');
    const reuse = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_1',
      round: 2,
      seq: 1,
      authToken: 'tok_d1_12345678',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_b', choice: 'MORE', token: 10 }],
    });
    expect(reuse.accepted).toBe(false);
    expect(reuse.error).toMatch(/already used/i);
  });

  it('supports Friendship Override, anytime Host takeover, and per-device hot-swap', () => {
    let state = createInitialRoom('Alice');
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_bob',
      seq: 1,
      authToken: 'tok_bob_1234567',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob Phone',
      players: [{ id: 'p_b', name: 'Bob', color: '#f59e0b' }],
    }).state;

    state = startGame(state);
    // Hot-swap Bob's device from WebRTC to QR mid-game
    state = setDeviceTransport(state, 'd_bob', 'qr');
    expect(state.devices['d_bob']?.transport).toBe('qr');

    state = selectRoundMode(state, 'multiple_choice');
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_bob',
      round: 1,
      seq: 1,
      authToken: 'tok_bob_1234567',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_b', choice: 'B', token: 7 }],
    }).state;
    state = revealRound(state, 'A');

    // Bob was auto-scored wrong, apply Friendship Clause override!
    expect(state.activeRound.outcomes?.['p_b']?.autoCorrect).toBe(false);
    state = toggleFriendshipOverride(state, 'p_b');
    expect(state.activeRound.outcomes?.['p_b']?.finalCorrect).toBe(true);
    expect(state.activeRound.outcomes?.['p_b']?.overridden).toBe(true);

    state = commitRoundAndAdvance(state);
    expect(state.players.find((p) => p.id === 'p_b')?.score).toBe(7);

    // Host takes over Bob's seat (dead battery), preserving score and usedTokens
    state = takeOverPlayerOnHost(state, 'p_b');
    const bob = state.players.find((p) => p.id === 'p_b')!;
    expect(bob.deviceId).toBe(state.hostDeviceId);
    expect(bob.score).toBe(7);
    expect(bob.usedTokens).toEqual([7]);
  });

  it('plays a complete 10-round game to finished standings', () => {
    let state = createInitialRoom('Alice');
    state = addHostLocalPlayer(state, 'Bob');
    state = startGame(state);
    const [p1, p2] = state.players;

    for (let r = 0; r < DEFAULT_TOKEN_VALUES.length; r++) {
      state = selectRoundMode(state, 'true_false');
      state = submitHostLocalBets(state, [
        { playerId: p1!.id, choice: 'TRUE', token: DEFAULT_TOKEN_VALUES[r]! },
        { playerId: p2!.id, choice: 'FALSE', token: DEFAULT_TOKEN_VALUES[r]! },
      ]);
      state = revealRound(state, 'TRUE');
      state = commitRoundAndAdvance(state);
    }

    expect(state.phase).toBe('finished');
    expect(state.history).toHaveLength(10);
    expect(state.players.find((p) => p.id === p1!.id)?.score).toBe(55);
    expect(state.players.find((p) => p.id === p2!.id)?.score).toBe(0);
  });

  it('handles 1-round games and truncates emoji names without splitting surrogate pairs', () => {
    const longEmojiName = '🚀'.repeat(20); // 40 UTF-16 units
    let state = createInitialRoom(longEmojiName, undefined, { totalRounds: 1, tokenValues: [5] });
    const hostName = state.players[0]!.name;
    expect(hostName.length).toBeLessThanOrEqual(32);
    // No lone surrogates
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(hostName)).toBe(false);
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(hostName)).toBe(false);

    state = startGame(state);
    state = selectRoundMode(state, 'true_false');
    state = submitHostLocalBets(state, [
      { playerId: state.players[0]!.id, choice: 'TRUE', token: 5 },
    ]);
    state = revealRound(state, 'TRUE');
    state = commitRoundAndAdvance(state);
    expect(state.phase).toBe('finished');
    expect(state.players[0]!.score).toBe(5);
  });

  it('enforces Table Display Only invariants and storage validation rules', () => {
    let display = createDisplayOnlyRoom();
    expect(display.displayOnly).toBe(true);
    expect(display.players).toEqual([]);
    expect(display.devices[display.hostDeviceId]?.label).toBe('Table Display');
    expect(isValidRoomState(display)).toBe(true);

    // Cannot start game with 0 players
    expect(startGame(display)).toBe(display);
    // Cannot add local seats in displayOnly
    expect(addHostLocalPlayer(display, 'Local')).toBe(display);
    // Cannot pass validation when players: [] outside lobby, displayOnly invalid, or host-owned seat present
    expect(isValidRoomState({ ...display, phase: 'mode_select' })).toBe(false);
    expect(isValidRoomState({ ...display, phase: 'finished' })).toBe(false);
    expect(isValidRoomState({ ...display, displayOnly: false })).toBe(false);
    expect(isValidRoomState({ ...display, displayOnly: 'yes' })).toBe(false);
    expect(
      isValidRoomState({
        ...display,
        players: [
          {
            id: 'p_bad',
            name: 'Sneaky',
            color: '#38bdf8',
            deviceId: display.hostDeviceId,
            usedTokens: [],
            keptTokens: [],
            discardedTokens: [],
            score: 0,
          },
        ],
      }),
    ).toBe(false);

    // Legacy saved room without displayOnly backfills to false
    const legacy = createInitialRoom('Alice');
    delete (legacy as { displayOnly?: boolean }).displayOnly;
    const mem = new Map<string, string>([['cb_host_state_v1', JSON.stringify(legacy)]]);
    const loaded = loadHostStateResult({
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => void mem.set(k, v),
      removeItem: (k) => void mem.delete(k),
    });
    expect(loaded.value?.displayOnly).toBe(false);

    // Remote player joins -> still cannot add local seats, remove seats, or take over!
    display = applyClientRpc(display, {
      v: 1,
      roomId: display.roomId,
      deviceId: 'd_dana',
      seq: 1,
      authToken: 'secret_dana_1234',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Dana',
      players: [{ id: 'p_dana', name: 'Dana', color: '#10b981' }],
    }).state;
    expect(display.players).toHaveLength(1);
    expect(addHostLocalPlayer(display, 'Sneaky')).toBe(display);
    expect(removeHostLocalPlayer(display, 'p_dana')).toBe(display);
    expect(takeOverPlayerOnHost(display, 'p_dana')).toBe(display);

    // Game starts once >= 1 remote player joins
    display = startGame(display);
    expect(display.phase).toBe('mode_select');
    expect(display.activeRound.readerPlayerId).toBe('p_dana');
    expect(takeOverPlayerOnHost(display, 'p_dana')).toBe(display);
  });

  it('tracks multi-game history, resets tokens for Game 2, isolates seq keys, and aggregates Table Leaderboard', () => {
    let state = createInitialRoom('Alice', undefined, { totalRounds: 1, tokenValues: [5] });
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_bob',
      seq: 1,
      authToken: 'secret_bob_1234',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
    }).state;
    const aliceId = state.players[0]!.id;

    // Game 1: Bob wins (5 vs 0)
    state = startGame(state);
    state = selectRoundMode(state, 'true_false');
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_bob',
      round: 1,
      seq: 2,
      authToken: 'secret_bob_1234',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_bob', choice: 'TRUE', token: 5 }],
    }).state;
    state = revealRound(state, 'TRUE');
    state = commitRoundAndAdvance(state, 1000);
    expect(state.phase).toBe('finished');
    expect(state.completedGames).toHaveLength(1);
    expect(state.completedGames[0]!.standings[0]!.playerId).toBe('p_bob');

    // Start Game 2 (keeping players & WebRTC device!)
    state = startNextGame(state);
    expect(state.gameNumber).toBe(2);
    expect(state.round).toBe(1);
    expect(state.phase).toBe('mode_select');
    expect(state.players.every((p) => p.score === 0 && p.usedTokens.length === 0)).toBe(true);
    expect(state.devices['d_bob']?.transport).toBe('webrtc');

    // Snapshot carries gameNumber & tableWins
    const snap2 = buildHostSnapshot(state);
    expect(snap2.gameNumber).toBe(2);
    expect(snap2.tableWins).toEqual({ p_bob: 1 });

    // Game 2 Round 1: replaying Game 1's Round 1 bet QR (seq=2) is rejected as a duplicate!
    state = selectRoundMode(state, 'true_false');
    const staleReplay = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_bob',
      round: 1,
      seq: 2,
      authToken: 'secret_bob_1234',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_bob', choice: 'FALSE', token: 5 }],
    });
    expect(staleReplay.accepted).toBe(true);
    expect(staleReplay.duplicate).toBe(true);
    expect(staleReplay.state.activeRound.bets['p_bob']).toBeUndefined();

    // Game 2 Round 1: an UNPROCESSED Game 1 pick (seq=99, omitted/legacy gameNumber=1) is rejected!
    const unprocessedG1 = applyClientRpc(staleReplay.state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_bob',
      round: 1,
      seq: 99,
      authToken: 'secret_bob_1234',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_bob', choice: 'TRUE', token: 5 }],
    });
    expect(unprocessedG1.accepted).toBe(false);
    expect(unprocessedG1.error).toMatch(/Game mismatch.*Host Sync QR/i);
    expect(unprocessedG1.state.activeRound.bets['p_bob']).toBeUndefined();

    // Game 2 Round 1: a new increasing seq=3 submission bound to gameNumber=2 is accepted.
    const g2Bet = applyClientRpc(unprocessedG1.state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_bob',
      gameNumber: 2,
      round: 1,
      seq: 3,
      authToken: 'secret_bob_1234',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_bob', choice: 'FALSE', token: 5 }],
    });
    expect(g2Bet.accepted).toBe(true);
    expect(g2Bet.duplicate).toBeUndefined();
    state = submitHostLocalBets(g2Bet.state, [{ playerId: aliceId, choice: 'TRUE', token: 5 }]);
    state = revealRound(state, 'TRUE');
    state = commitRoundAndAdvance(state, 2000);

    // Table Leaderboard shows Alice & Bob tied 1 win each, 5 total pts each!
    const lb = computeTableLeaderboard(state.players, state.completedGames);
    expect(lb).toHaveLength(2);
    expect(lb.every((e) => e.gamesWon === 1 && e.gamesPlayed === 2 && e.totalPoints === 5 && e.rank === 1)).toBe(true);

    // Return to Table Lobby unlocks seats & allows removing Bob (cleans up device entry)
    state = returnToTableLobby(state);
    expect(state.phase).toBe('lobby');
    expect(state.gameNumber).toBe(3);
    expect(state.devices['d_bob']?.lockedSeats).toBe(false);
    state = removePlayerInLobby(state, 'p_bob');
    expect(state.players).toHaveLength(1);
    expect(state.devices['d_bob']).toBeUndefined();

    // Corrupt completedGames entries are rejected by storage validator
    expect(isValidRoomState({ ...state, completedGames: [null] })).toBe(false);
    expect(isValidRoomState({ ...state, completedGames: [{ gameNumber: 1, standings: null }] })).toBe(false);
  });

  it('caps processedSeqs at MAX_PROCESSED_SEQS and rejects oversized persisted maps', () => {
    let state = createInitialRoom('Alice');
    const join = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_cap',
      seq: 1,
      authToken: 'secret_cap_1234',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Cap Phone',
      players: [{ id: 'p_cap', name: 'Cap', color: '#f59e0b' }],
    });
    expect(join.accepted).toBe(true);
    state = join.state;

    // Seed 260 synthetic dedupe entries
    const bloated: Record<string, number> = {};
    for (let i = 0; i < 260; i++) bloated[`old_${i}:1:SUBMIT_BETS`] = 1;
    state = { ...state, processedSeqs: bloated };
    expect(isValidRoomState(state)).toBe(false);

    // Next accepted RPC prunes processedSeqs back down to <= 256 while preserving the newest key
    const nextJoin = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_cap',
      seq: 2,
      authToken: 'secret_cap_1234',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Cap Phone',
      players: [{ id: 'p_cap', name: 'Cap', color: '#f59e0b' }],
    });
    expect(nextJoin.accepted).toBe(true);
    const keys = Object.keys(nextJoin.state.processedSeqs);
    expect(keys.length).toBeLessThanOrEqual(256);
    expect(nextJoin.state.processedSeqs['d_cap:0:JOIN_DEVICE']).toBe(2);
    expect(isValidRoomState(nextJoin.state)).toBe(true);
  });

  it('preserves active JOIN_DEVICE dedupe keys over removed-device keys and evicts oldest on overflow', () => {
    let base = createInitialRoom('Alice');
    base = applyClientRpc(base, {
      v: 1,
      roomId: base.roomId,
      deviceId: 'd_cap',
      seq: 1,
      authToken: 'secret_cap_1234',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Cap Phone',
      players: [{ id: 'p_cap', name: 'Cap', color: '#f59e0b' }],
    }).state;

    // Case 1: mixed keys — 5 active JOIN_DEVICE keys survive while oldest removed-device keys are evicted
    const mixedDevices = { ...base.devices };
    const mixed: Record<string, number> = {};
    for (let i = 0; i < 5; i++) {
      mixedDevices[`join_${i}`] = {
        id: `join_${i}`,
        label: `Join ${i}`,
        transport: 'qr',
        isHost: false,
        lockedSeats: false,
        connected: false,
        lastSeenAt: 0,
      };
      mixed[`join_${i}:0:JOIN_DEVICE`] = 1;
    }
    for (let i = 0; i < 255; i++) mixed[`old_${i}:1:SUBMIT_BETS`] = 1;
    const afterMixed = applyClientRpc(
      { ...base, devices: mixedDevices, processedSeqs: mixed },
      {
        v: 1,
        roomId: base.roomId,
        deviceId: 'd_cap',
        seq: 2,
        authToken: 'secret_cap_1234',
        type: 'JOIN_DEVICE',
        transport: 'qr',
        label: 'Cap Phone',
        players: [{ id: 'p_cap', name: 'Cap', color: '#f59e0b' }],
      },
    );
    expect(afterMixed.accepted).toBe(true);
    expect(Object.keys(afterMixed.state.processedSeqs)).toHaveLength(256);
    expect(afterMixed.state.processedSeqs['d_cap:0:JOIN_DEVICE']).toBe(2);
    for (let i = 0; i < 5; i++) {
      expect(afterMixed.state.processedSeqs[`join_${i}:0:JOIN_DEVICE`]).toBe(1);
    }
    for (let i = 0; i < 5; i++) {
      expect(afterMixed.state.processedSeqs[`old_${i}:1:SUBMIT_BETS`]).toBeUndefined();
    }
    expect(afterMixed.state.processedSeqs['old_5:1:SUBMIT_BETS']).toBe(1);
    expect(isValidRoomState(afterMixed.state)).toBe(true);
    // Replaying the updated JOIN_DEVICE seq is still rejected as a duplicate
    const mixedReplay = applyClientRpc(afterMixed.state, {
      v: 1,
      roomId: base.roomId,
      deviceId: 'd_cap',
      seq: 2,
      authToken: 'secret_cap_1234',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Cap Phone',
      players: [{ id: 'p_cap', name: 'Cap', color: '#f59e0b' }],
    });
    expect(mixedReplay.duplicate).toBe(true);

    // Case 2: >256 JOIN_DEVICE keys — oldest JOIN_DEVICE keys are evicted to stay within cap
    const allJoins: Record<string, number> = {};
    for (let i = 0; i < 260; i++) allJoins[`join_${i}:0:JOIN_DEVICE`] = 1;
    const afterOverflow = applyClientRpc(
      { ...base, processedSeqs: allJoins },
      {
        v: 1,
        roomId: base.roomId,
        deviceId: 'd_cap',
        seq: 2,
        authToken: 'secret_cap_1234',
        type: 'JOIN_DEVICE',
        transport: 'qr',
        label: 'Cap Phone',
        players: [{ id: 'p_cap', name: 'Cap', color: '#f59e0b' }],
      },
    );
    expect(afterOverflow.accepted).toBe(true);
    expect(Object.keys(afterOverflow.state.processedSeqs)).toHaveLength(256);
    expect(afterOverflow.state.processedSeqs['d_cap:0:JOIN_DEVICE']).toBe(2);
    for (let i = 0; i < 5; i++) {
      expect(afterOverflow.state.processedSeqs[`join_${i}:0:JOIN_DEVICE`]).toBeUndefined();
    }
    for (let i = 5; i < 260; i++) {
      expect(afterOverflow.state.processedSeqs[`join_${i}:0:JOIN_DEVICE`]).toBe(1);
    }
    expect(isValidRoomState(afterOverflow.state)).toBe(true);
  });

  it('protects current-round watermarks over obsolete JOIN_DEVICE and past-round keys', () => {
    let state = createInitialRoom('Alice');
    // Join and remove 254 distinct devices in the lobby (their JOIN_DEVICE keys remain)
    for (let i = 0; i < 254; i++) {
      const devId = `d_tmp_${i}`;
      const pId = `p_tmp_${i}`;
      state = applyClientRpc(state, {
        v: 1,
        roomId: state.roomId,
        deviceId: devId,
        seq: 1,
        authToken: `tok_tmp_${i}_1234`,
        type: 'JOIN_DEVICE',
        transport: 'qr',
        label: `Temp ${i}`,
        players: [{ id: pId, name: `Temp${i}`, color: '#38bdf8' }],
      }).state;
      state = removePlayerInLobby(state, pId);
    }

    // Join active devices A and B, start round 1 (True/False)
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_a',
      seq: 1,
      authToken: 'tok_a_123456',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Phone A',
      players: [{ id: 'p_a', name: 'A', color: '#f59e0b' }],
    }).state;
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_b',
      seq: 1,
      authToken: 'tok_b_123456',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Phone B',
      players: [{ id: 'p_b', name: 'B', color: '#10b981' }],
    }).state;
    state = startGame(state);
    state = selectRoundMode(state, 'true_false');

    // A submits seq 2 (TRUE), then updates with seq 3 (FALSE)
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_a',
      round: 1,
      seq: 2,
      authToken: 'tok_a_123456',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_a', choice: 'TRUE', token: 5 }],
    }).state;
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_a',
      round: 1,
      seq: 3,
      authToken: 'tok_a_123456',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_a', choice: 'FALSE', token: 6 }],
    }).state;

    // B's bet triggers eviction — obsolete removed-device JOIN_DEVICE keys must be evicted first
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_b',
      round: 1,
      seq: 2,
      authToken: 'tok_b_123456',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_b', choice: 'TRUE', token: 4 }],
    }).state;

    expect(Object.keys(state.processedSeqs)).toHaveLength(256);
    expect(state.processedSeqs['d_a:1:SUBMIT_BETS']).toBe(3);
    expect(state.processedSeqs['d_b:1:SUBMIT_BETS']).toBe(2);
    expect(state.processedSeqs['d_a:0:JOIN_DEVICE']).toBe(1);
    expect(state.processedSeqs['d_b:0:JOIN_DEVICE']).toBe(1);

    // Replaying A's old seq 2 (TRUE) must be deduplicated and leave FALSE untouched
    const replay = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_a',
      round: 1,
      seq: 2,
      authToken: 'tok_a_123456',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_a', choice: 'TRUE', token: 5 }],
    });
    expect(replay.accepted).toBe(true);
    expect(replay.duplicate).toBe(true);
    expect(replay.state.activeRound.bets['p_a']?.choice).toBe('FALSE');

    // Tier 1 check: past-round keys for active devices are evicted before active JOIN_DEVICE (tier 2) and current round (tier 3)
    const pastRoundHeavy: Record<string, number> = {
      'd_a:0:JOIN_DEVICE': 1,
      'd_b:0:JOIN_DEVICE': 1,
      'd_a:2:SUBMIT_BETS': 3,
    };
    for (let r = 1; r <= 253; r++) pastRoundHeavy[`d_a:${r === 2 ? 999 : r}:SUBMIT_ESTIMATES`] = 1;
    const round2 = { ...state, round: 2, processedSeqs: pastRoundHeavy };
    const afterRound2Bet = applyClientRpc(round2, {
      v: 1,
      roomId: round2.roomId,
      deviceId: 'd_b',
      round: 2,
      seq: 2,
      authToken: 'tok_b_123456',
      type: 'SUBMIT_BETS',
      entries: [{ playerId: 'p_b', choice: 'TRUE', token: 4 }],
    });
    expect(afterRound2Bet.accepted).toBe(true);
    expect(Object.keys(afterRound2Bet.state.processedSeqs)).toHaveLength(256);
    expect(afterRound2Bet.state.processedSeqs['d_a:1:SUBMIT_ESTIMATES']).toBeUndefined();
    expect(afterRound2Bet.state.processedSeqs['d_a:0:JOIN_DEVICE']).toBe(1);
    expect(afterRound2Bet.state.processedSeqs['d_b:0:JOIN_DEVICE']).toBe(1);
    expect(afterRound2Bet.state.processedSeqs['d_a:2:SUBMIT_BETS']).toBe(3);
    expect(afterRound2Bet.state.processedSeqs['d_b:2:SUBMIT_BETS']).toBe(2);
  });

  it('migrates oversized legacy processedSeqs maps on load without deleting the room and rejects corrupt maps', () => {
    let legacy = createInitialRoom('Alice');
    const devices = { ...legacy.devices };
    const players = [...legacy.players];
    const processedSeqs: Record<string, number> = {};

    // 23 active remote devices completing 6 Number Line rounds = 23 + 276 = 299 keys
    for (let d = 0; d < 23; d++) {
      const devId = `d_${d}`;
      devices[devId] = {
        id: devId,
        label: `Phone ${d}`,
        transport: 'qr',
        isHost: false,
        lockedSeats: true,
        connected: true,
        lastSeenAt: 1000,
      };
      players.push({
        id: `p_${d}`,
        name: `P${d}`,
        color: '#38bdf8',
        deviceId: devId,
        usedTokens: [1],
        keptTokens: [],
        discardedTokens: [],
        score: d,
      });
      processedSeqs[`${devId}:0:JOIN_DEVICE`] = 1;
      for (let r = 1; r <= 6; r++) {
        processedSeqs[`${devId}:${r}:SUBMIT_ESTIMATES`] = r * 2;
        processedSeqs[`${devId}:${r}:SUBMIT_BETS`] = r * 2 + 1;
      }
    }
    legacy = { ...legacy, round: 6, phase: 'bet', devices, players, processedSeqs };
    expect(Object.keys(legacy.processedSeqs)).toHaveLength(299);
    // Strict validator still enforces MAX_PROCESSED_SEQS
    expect(isValidRoomState(legacy)).toBe(false);

    const mem = new Map<string, string>([['cb_host_state_v1', JSON.stringify(legacy)]]);
    const adapter = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
    };
    const loaded = loadHostStateResult(adapter);
    expect(loaded.corruptCleared).toBe(false);
    expect(loaded.value).not.toBeNull();
    expect(Object.keys(loaded.value!.processedSeqs)).toHaveLength(256);
    expect(loaded.value!.players).toHaveLength(24);
    expect(loaded.value!.players[23]!.score).toBe(22);
    // Active round-6 watermarks and JOIN_DEVICE keys survived migration
    expect(loaded.value!.processedSeqs['d_0:6:SUBMIT_BETS']).toBe(13);
    expect(loaded.value!.processedSeqs['d_22:6:SUBMIT_ESTIMATES']).toBe(12);
    expect(loaded.value!.processedSeqs['d_0:0:JOIN_DEVICE']).toBe(1);
    // Migrated room is persisted and passes strict validation on reload
    const persisted = mem.get('cb_host_state_v1');
    expect(persisted).toBeDefined();
    expect(isValidRoomState(JSON.parse(persisted!))).toBe(true);

    // Throwing setItem during migration still returns the recovered room without clearing storage
    const readOnlyAdapter = {
      getItem: (k: string) => (k === 'cb_host_state_v1' ? JSON.stringify(legacy) : null),
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('Should not clear valid legacy room');
      },
    };
    const readOnlyLoaded = loadHostStateResult(readOnlyAdapter);
    expect(readOnlyLoaded.corruptCleared).toBe(false);
    expect(readOnlyLoaded.value).not.toBeNull();
    expect(Object.keys(readOnlyLoaded.value!.processedSeqs)).toHaveLength(256);

    // Non-integer, negative, and float values in processedSeqs are quarantined and cleared
    for (const badEntry of ['bad', -1, 1.5]) {
      mem.set(
        'cb_host_state_v1',
        JSON.stringify({ ...createInitialRoom('Alice'), processedSeqs: { 'd_a:0:JOIN_DEVICE': badEntry } }),
      );
      const badVal = loadHostStateResult(adapter);
      expect(badVal.value).toBeNull();
      expect(badVal.corruptCleared).toBe(true);
      expect(mem.has('cb_host_state_v1')).toBe(false);
    }

    // Oversized (> MAX_LEGACY_PROCESSED_SEQS) map is quarantined and cleared
    const huge: Record<string, number> = {};
    for (let i = 0; i < 4097; i++) huge[`d_${i}:0:JOIN_DEVICE`] = 1;
    mem.set('cb_host_state_v1', JSON.stringify({ ...createInitialRoom('Alice'), processedSeqs: huge }));
    const tooHuge = loadHostStateResult(adapter);
    expect(tooHuge.value).toBeNull();
    expect(tooHuge.corruptCleared).toBe(true);
    expect(mem.has('cb_host_state_v1')).toBe(false);
  });
});
