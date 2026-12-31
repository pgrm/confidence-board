import { describe, expect, it } from 'vitest';
import {
  COMBINED_QR_PREFIX,
  compressSdp,
  decodeCombinedReturnQr,
  decodeRpcQr,
  decompressSdp,
  encodeCombinedReturnQr,
  encodeRpcQr,
  isClientRpc,
  isHostSnapshot,
} from '../src/protocol/qrCodec';
import { extractAnswerOfferTag, extractSdpUfrag } from '../src/protocol/sdpCodec';
import {
  addHostLocalPlayer,
  buildHostSnapshot,
  commitRoundAndAdvance,
  createInitialRoom,
  revealEstimates,
  revealRound,
  selectRoundMode,
  startGame,
  startNumberLineBetting,
  submitHostLocalBets,
  submitHostLocalEstimates,
} from '../src/engine/reducer';
import type { SubmitBetsRpc } from '../src/engine/types';

describe('qrCodec E1 salted RPC encoding', () => {
  it('round-trips batched bets, hides cleartext, and produces distinct salted codes', () => {
    const rpc: SubmitBetsRpc = {
      v: 1,
      roomId: 'ABC123',
      deviceId: 'd_pair1',
      round: 3,
      seq: 1,
      type: 'SUBMIT_BETS',
      entries: [
        { playerId: 'p_alice', choice: 'TRUE', token: 10 },
        { playerId: 'p_bob', choice: 'FALSE', token: 2 },
      ],
    };

    const q1 = encodeRpcQr(rpc);
    const q2 = encodeRpcQr(rpc);

    expect(q1.startsWith('E1:')).toBe(true);
    expect(q1).not.toBe(q2); // visually distinct thanks to random/time salt
    expect(q1).not.toContain('TRUE');
    expect(q1).not.toContain('FALSE');
    expect(q1).not.toContain('ABC123');

    const decoded = decodeRpcQr(q1);
    expect(isClientRpc(decoded)).toBe(true);
    expect(decoded).toEqual(rpc);
  });

  it('keeps a 6-player HostSnapshot QR compact (< 600 chars)', () => {
    let state = createInitialRoom('Alice');
    for (const name of ['Bob', 'Carol', 'Dave', 'Eve', 'Frank']) {
      state = addHostLocalPlayer(state, name);
    }
    state = startGame(state);
    state = selectRoundMode(state, 'true_false');
    const snap = buildHostSnapshot(state);

    const encoded = encodeRpcQr(snap);
    expect(encoded.length).toBeLessThan(600);

    const decoded = decodeRpcQr(encoded);
    expect(isHostSnapshot(decoded)).toBe(true);
    expect(decoded).toEqual(snap);
  });

  it('compacts 6-player Number Line estimate_reveal and reveal R10 snapshots tightly', () => {
    let state = createInitialRoom('Alice');
    for (const name of ['Bob', 'Carol', 'Dave', 'Eve', 'Frank']) {
      state = addHostLocalPlayer(state, name);
    }
    state = startGame(state);

    // Advance 9 rounds so players have lots of usedTokens (bitmask test)
    for (let r = 0; r < 9; r++) {
      state = selectRoundMode(state, 'true_false');
      state = submitHostLocalBets(
        state,
        state.players.map((p) => ({ playerId: p.id, choice: 'TRUE', token: r + 1 })),
      );
      state = revealRound(state, 'TRUE');
      state = commitRoundAndAdvance(state);
    }

    // Round 10: Number Line
    state = selectRoundMode(state, 'number_line');
    state = submitHostLocalEstimates(
      state,
      state.players.map((p, i) => ({
        playerId: p.id,
        value: (i + 1) * 100,
        display: String((i + 1) * 100),
      })),
    );
    state = revealEstimates(state);
    const estSnap = buildHostSnapshot(state);
    const estEncoded = encodeRpcQr(estSnap);
    expect(estEncoded.length).toBeLessThan(650);
    expect(decodeRpcQr(estEncoded)).toEqual(estSnap);

    state = startNumberLineBetting(state);
    state = submitHostLocalBets(
      state,
      state.players.map((p, i) => ({ playerId: p.id, choice: `S${i}`, token: 10 })),
    );
    state = revealRound(state, '250', 250);
    const revSnap = buildHostSnapshot(state);
    const revEncoded = encodeRpcQr(revSnap);
    expect(revEncoded.length).toBeLessThan(800);
    expect(decodeRpcQr(revEncoded)).toEqual(revSnap);
  });

  it('rejects invalid prefixes and corrupt data', () => {
    expect(() => decodeRpcQr('https://example.com')).toThrow();
    expect(() => decodeRpcQr('E1:AA')).toThrow();
  });
});

describe('qrCodec W1 minimal SDP compression', () => {
  it('compresses and reconstructs a DataChannel SDP with mDNS host candidates', () => {
    const sampleOffer: RTCSessionDescriptionInit = {
      type: 'offer',
      sdp: [
        'v=0',
        'o=- 5249210485 2 IN IP4 127.0.0.1',
        's=-',
        't=0 0',
        'a=group:BUNDLE 0',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'c=IN IP4 0.0.0.0',
        'a=ice-ufrag:AbCd',
        'a=ice-pwd:1234567890abcdefghijklmn',
        'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
        'a=setup:actpass',
        'a=mid:0',
        'a=sctp-port:5000',
        'a=candidate:1234 1 udp 2122260223 192.168.1.42 54321 typ host generation 0 ufrag AbCd network-id 1',
        'a=candidate:5678 1 udp 2122194687 1f4712db-ea17.local 54322 typ host generation 0',
        'a=candidate:9999 1 udp 1686052607 203.0.113.5 54323 typ srflx raddr 192.168.1.42 rport 54321',
        '',
      ].join('\r\n'),
    };

    const compressed = compressSdp(sampleOffer);
    expect(compressed.startsWith('W1:')).toBe(true);
    expect(compressed.length).toBeLessThan(480);

    const restored = decompressSdp(compressed);
    expect(restored.type).toBe('offer');
    expect(restored.sdp).toContain('a=ice-ufrag:AbCd');
    expect(restored.sdp).toContain('a=ice-pwd:1234567890abcdefghijklmn');
    expect(restored.sdp).toContain('192.168.1.42 54321 typ host');
    expect(restored.sdp).toContain('1f4712db-ea17.local 54322 typ host');
    expect(restored.sdp).not.toContain('typ srflx');
    expect(restored.sdp).toContain('a=sctp-port:5000');
  });

  it('rejects expanded IPv6 and IPv4-mapped loopback candidates in SDP and invalid marker playerIds in isHostSnapshot', () => {
    const fp = 'AA:'.repeat(31) + 'AA';
    const makeSdp = (cand: string) =>
      [
        'v=0',
        'a=ice-ufrag:AbCd',
        'a=ice-pwd:1234567890abcdefghijklmn',
        `a=fingerprint:sha-256 ${fp}`,
        'a=setup:actpass',
        `a=candidate:${cand}`,
      ].join('\r\n');

    expect(() => compressSdp({ type: 'offer', sdp: makeSdp('1 1 udp 2122260223 0:0:0:0:0:0:0:1 54321 typ host') })).toThrow();
    expect(() => compressSdp({ type: 'offer', sdp: makeSdp('1 1 udp 2122260223 ::ffff:127.0.0.1 54321 typ host') })).toThrow();
    expect(() => compressSdp({ type: 'offer', sdp: makeSdp('1 1 udp 2122260223 0.0.0.0 54321 typ host') })).toThrow();

    const badSnap = {
      ...buildHostSnapshot(createInitialRoom('Alice')),
      numberLine: {
        markers: [{ value: 10, display: '10', playerIds: ['__proto__'] }],
        slots: [
          { id: 'S0', label: '< 10', min: null, max: 10 },
          { id: 'S1', label: '> 10', min: 10, max: null },
        ],
      },
    };
    expect(isHostSnapshot(badSnap)).toBe(false);
  });

  it('round-trips C1 combined Return QR and rejects malformed/offer-typed payloads', () => {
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
    const answerToken = compressSdp({ type: 'answer', sdp: answerSdp });
    const joinRpc = {
      v: 1 as const,
      roomId: 'K7M2P9',
      deviceId: 'd_bob1',
      seq: 1,
      authToken: 'secret_bob_12345',
      type: 'JOIN_DEVICE' as const,
      transport: 'qr' as const,
      label: 'Bob',
      players: [{ id: 'p_bob1', name: 'Bob', color: '#f59e0b' }],
    };

    const combined = encodeCombinedReturnQr(joinRpc, answerToken);
    expect(combined.startsWith(COMBINED_QR_PREFIX)).toBe(true);
    const decoded = decodeCombinedReturnQr(combined);
    expect(decoded).toEqual({ joinRpc, answerToken });

    // Non-C1 returns null
    expect(decodeCombinedReturnQr(encodeRpcQr(joinRpc))).toBeNull();
    // Wrong SDP type (offer instead of answer) throws
    const offerToken = compressSdp({ type: 'offer', sdp: answerSdp.replace('active', 'actpass') });
    expect(() => decodeCombinedReturnQr(encodeCombinedReturnQr(joinRpc, offerToken))).toThrow(
      /Answer/i,
    );

    // Missing separator / non-JOIN_DEVICE / corrupt E1: / corrupt W1:
    expect(() => decodeCombinedReturnQr('C1:E1:ONLY_ONE_PART')).toThrow();
    expect(() => decodeCombinedReturnQr('C1:E1:AAAA.W1:BBBB')).toThrow();
    const betRpc = {
      v: 1 as const,
      roomId: 'K7M2P9',
      deviceId: 'd_bob1',
      round: 1,
      seq: 2,
      type: 'SUBMIT_BETS' as const,
      entries: [{ playerId: 'p_bob1', choice: 'TRUE', token: 5 }],
    };
    expect(() => decodeCombinedReturnQr(encodeCombinedReturnQr(betRpc as never, answerToken))).toThrow();
    expect(() => decodeCombinedReturnQr(`C1:${encodeRpcQr(joinRpc)}.W1:BAD`)).toThrow();
  });

  it('round-trips snapshots with gameNumber & tableWins and rejects malformed RPC/snapshot shapes', () => {
    let state = createInitialRoom('Alice');
    state = addHostLocalPlayer(state, 'Bob');
    state = startGame(state);
    state = selectRoundMode(state, 'true_false');
    state = {
      ...state,
      gameNumber: 3,
      completedGames: [
        {
          gameNumber: 1,
          finishedAt: 1000,
          totalRounds: 1,
          standings: [
            { playerId: state.players[0]!.id, name: 'Alice', color: '#3b82f6', score: 5, rank: 1, won: true },
          ],
          history: [],
        },
      ],
    };
    const snap = buildHostSnapshot(state);
    expect(snap.gameNumber).toBe(3);
    expect(snap.tableWins).toEqual({ [state.players[0]!.id]: 1 });
    const decoded = decodeRpcQr(encodeRpcQr(snap));
    expect(decoded).toEqual(snap);

    expect(isClientRpc(null)).toBe(false);
    expect(isClientRpc({ v: 2 })).toBe(false);
    expect(isClientRpc({ v: 1, roomId: 'ABC', deviceId: '__proto__', seq: 1, type: 'JOIN_DEVICE' })).toBe(false);
    expect(isClientRpc({ v: 1, roomId: 'ABC', deviceId: 'd_1', seq: 1, type: 'UNKNOWN' })).toBe(false);
    expect(isClientRpc({ v: 1, roomId: 'ABC', deviceId: 'd_1', seq: 1, round: 0, type: 'SUBMIT_BETS', entries: [] })).toBe(false);
    expect(isClientRpc({ v: 1, roomId: 'ABC', deviceId: 'd_1', seq: 1, round: 1, type: 'SUBMIT_ESTIMATES', entries: [] })).toBe(false);
    expect(isHostSnapshot({ ...snap, reveal: { correctAnswer: 'TRUE', outcomes: { bad: { choice: 'TRUE', token: -1, correct: true, overridden: false } } } })).toBe(false);

    // gameNumber round-trip on SUBMIT_BETS & SUBMIT_ESTIMATES + invalid gameNumber rejection
    const g2Bet = {
      v: 1 as const,
      roomId: 'ABC123',
      deviceId: 'd_1',
      gameNumber: 2,
      round: 1,
      seq: 3,
      type: 'SUBMIT_BETS' as const,
      entries: [{ playerId: 'p_1', choice: 'TRUE', token: 5 }],
    };
    const g2Est = {
      v: 1 as const,
      roomId: 'ABC123',
      deviceId: 'd_1',
      gameNumber: 2,
      round: 2,
      seq: 4,
      type: 'SUBMIT_ESTIMATES' as const,
      entries: [{ playerId: 'p_1', value: 42, display: '42' }],
    };
    expect(decodeRpcQr(encodeRpcQr(g2Bet))).toEqual(g2Bet);
    expect(decodeRpcQr(encodeRpcQr(g2Est))).toEqual(g2Est);
    expect(isClientRpc({ ...g2Bet, gameNumber: 0 })).toBe(false);
    expect(isClientRpc({ ...g2Est, gameNumber: 0 })).toBe(false);

    // HostSnapshot lockedChoices round-trip (both with and without tableWins)
    const betSnapWithWins = {
      ...snap,
      phase: 'bet' as const,
      lockedPlayerIds: [state.players[0]!.id],
      lockedChoices: { [state.players[0]!.id]: 'TRUE' },
      reveal: null,
    };
    expect(decodeRpcQr(encodeRpcQr(betSnapWithWins))).toEqual(betSnapWithWins);
    const betSnapNoWins = {
      ...betSnapWithWins,
      gameNumber: undefined,
      tableWins: undefined,
    };
    delete (betSnapNoWins as Record<string, unknown>)['gameNumber'];
    delete (betSnapNoWins as Record<string, unknown>)['tableWins'];
    expect(decodeRpcQr(encodeRpcQr(betSnapNoWins))).toEqual(betSnapNoWins);
    expect(
      isHostSnapshot({ ...betSnapNoWins, lockedChoices: { [state.players[0]!.id]: 10 } }),
    ).toBe(false);

    // UPDATE_PROFILE round-trip & strict validation
    const profileRpc = {
      v: 1 as const,
      roomId: 'ABC123',
      deviceId: 'd_1',
      seq: 5,
      authToken: 'secret_token_1234',
      type: 'UPDATE_PROFILE' as const,
      players: [{ id: 'p_1', name: 'Renamed', color: '#84cc16' }],
    };
    expect(isClientRpc(profileRpc)).toBe(true);
    expect(decodeRpcQr(encodeRpcQr(profileRpc))).toEqual(profileRpc);
    expect(isClientRpc({ ...profileRpc, players: [] })).toBe(false);
    expect(isClientRpc({ ...profileRpc, players: [{ id: 'p_1', name: '   ', color: '#84cc16' }] })).toBe(false);
    expect(isClientRpc({ ...profileRpc, players: [{ id: 'p_1', name: 'Bad', color: 'red' }] })).toBe(false);
  });

  it('embeds optional answer ou offer tag, stays backward compatible, and rejects invalid ou', () => {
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

    const offerSdp = makeSdp('actpass', 'OfferUfrag1');
    const answerSdp = makeSdp('active', 'AnswerUfrag1');
    expect(extractSdpUfrag(offerSdp)).toBe('OfferUfrag1');
    expect(extractSdpUfrag('no ufrag here')).toBeNull();
    expect(extractSdpUfrag('a=ice-ufrag:bad value!\r\n')).toBeNull();

    // Answer with ou tag
    const taggedAnswer = compressSdp({ type: 'answer', sdp: answerSdp }, 'OfferUfrag1');
    expect(extractAnswerOfferTag(taggedAnswer)).toBe('OfferUfrag1');
    expect(decompressSdp(taggedAnswer).type).toBe('answer');

    // Backward-compatible Answer without ou tag
    const untaggedAnswer = compressSdp({ type: 'answer', sdp: answerSdp });
    expect(extractAnswerOfferTag(untaggedAnswer)).toBeNull();
    expect(decompressSdp(untaggedAnswer).type).toBe('answer');

    // Offers never emit ou tag
    const offerToken = compressSdp({ type: 'offer', sdp: offerSdp }, 'IgnoredUfrag');
    expect(extractAnswerOfferTag(offerToken)).toBeNull();
    expect(extractAnswerOfferTag('E1:NOT_AN_ANSWER')).toBeNull();
    expect(extractAnswerOfferTag('W1:!!!')).toBeNull();

    // Corrupt / invalid ou rejected by decompressSdp (including ou injected into an offer)
    const rawOfferObj = JSON.parse(
      Buffer.from(offerToken.slice(3), 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const badOffer = `W1:${Buffer.from(JSON.stringify({ ...rawOfferObj, ou: 'OfferUfrag1' })).toString('base64url')}`;
    expect(() => decompressSdp(badOffer)).toThrow(/offer tag/i);

    const rawAnsObj = JSON.parse(
      Buffer.from(taggedAnswer.slice(3), 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const badAns = `W1:${Buffer.from(JSON.stringify({ ...rawAnsObj, ou: 'bad ufrag!' })).toString('base64url')}`;
    expect(() => decompressSdp(badAns)).toThrow(/offer tag/i);
    expect(extractAnswerOfferTag(badAns)).toBeNull();
  });

  it('round-trips optional JOIN_DEVICE profileUpdate flag and rejects invalid values', () => {
    const baseJoin = {
      v: 1 as const,
      roomId: 'ABC123',
      deviceId: 'd_dev1',
      seq: 2,
      authToken: 'secret_123456',
      type: 'JOIN_DEVICE' as const,
      transport: 'qr' as const,
      label: 'Alice Phone',
      players: [{ id: 'p_1', name: 'Alice', color: '#38bdf8' }],
    };
    const editJoin = { ...baseJoin, profileUpdate: true };

    const decodedEdit = decodeRpcQr(encodeRpcQr(editJoin));
    expect(isClientRpc(decodedEdit)).toBe(true);
    expect(decodedEdit).toEqual(editJoin);

    const decodedPlain = decodeRpcQr(encodeRpcQr(baseJoin));
    expect(isClientRpc(decodedPlain)).toBe(true);
    expect(decodedPlain).toEqual(baseJoin);
    if (isClientRpc(decodedPlain) && decodedPlain.type === 'JOIN_DEVICE') {
      expect('profileUpdate' in decodedPlain).toBe(false);
    }

    expect(isClientRpc({ ...baseJoin, profileUpdate: 'yes' })).toBe(false);
    expect(isClientRpc({ ...baseJoin, profileUpdate: 1 })).toBe(false);
    expect(isClientRpc({ ...baseJoin, profileUpdate: false })).toBe(true);

    const decodedFalse = decodeRpcQr(encodeRpcQr({ ...baseJoin, profileUpdate: false }));
    expect(decodedFalse).toEqual(baseJoin);
    if (isClientRpc(decodedFalse) && decodedFalse.type === 'JOIN_DEVICE') {
      expect('profileUpdate' in decodedFalse).toBe(false);
    }

    // Wire-level validation for the optional 9th JOIN_DEVICE tuple element
    const encodeRawTuple = (tuple: unknown[]): string => {
      const plain = new TextEncoder().encode(JSON.stringify(tuple));
      let x = 0x6d2b79f5; // xorshift32 seed for zero salt [0,0,0,0]
      const out = new Uint8Array(4 + plain.length);
      let word = 0;
      for (let i = 0; i < plain.length; i++) {
        if ((i & 3) === 0) {
          x ^= x << 13;
          x ^= x >>> 17;
          x ^= x << 5;
          word = x >>> 0;
        }
        out[4 + i] = plain[i]! ^ ((word >>> ((i & 3) * 8)) & 0xff);
      }
      return `E1:${Buffer.from(out).toString('base64url')}`;
    };

    const wireBase = [
      'j',
      'ABC123',
      'd_dev1',
      2,
      'q',
      'Alice Phone',
      [['Alice', '#38bdf8', 'p_1']],
      'secret_123456',
    ];
    const decodedZero = decodeRpcQr(encodeRawTuple([...wireBase, 0]));
    expect(decodedZero).toEqual(baseJoin);
    if (isClientRpc(decodedZero) && decodedZero.type === 'JOIN_DEVICE') {
      expect('profileUpdate' in decodedZero).toBe(false);
    }
    for (const badFlag of [2, '1', null, true]) {
      expect(() => decodeRpcQr(encodeRawTuple([...wireBase, badFlag]))).toThrow(/profileUpdate/i);
    }
    expect(() => decodeRpcQr(encodeRawTuple([...wireBase, 1, 'extra']))).toThrow(
      /Invalid JOIN_DEVICE tuple/i,
    );
  });
});
