import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { formatNumberCompact, parseSmartNumber } from '../src/engine/numberParser';
import {
  addHostLocalPlayer,
  applyClientRpc,
  buildHostSnapshot,
  commitRoundAndAdvance,
  createInitialRoom,
  revealEstimates,
  revealRound,
  selectRoundMode,
  setDeviceTransport,
  startGame,
  startNumberLineBetting,
  submitHostLocalBets,
  submitHostLocalEstimates,
  takeOverPlayerOnHost,
  toggleFriendshipOverride,
} from '../src/engine/reducer';
import { buildNumberLine, isNumberLineSlotWinning } from '../src/engine/scoring';
import {
  DEFAULT_TOKEN_VALUES,
  HEX_COLOR_PATTERN,
  MODE_CHOICES,
  PLAYER_COLORS,
  VALID_PHASES,
  VALID_ROUND_MODES,
  type ClientRpc,
  type EstimateEntry,
  type HostSnapshot,
  type RoomState,
  type SubmitBetsRpc,
} from '../src/engine/types';
import {
  compressSdp,
  decodeRpcQr,
  decompressSdp,
  encodeRpcQr,
} from '../src/protocol/qrCodec';

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const safeIdArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/).filter(
  (s) => s !== '__proto__' && s !== 'constructor' && s !== 'prototype',
);
const hexColorArb = fc.constantFrom(...PLAYER_COLORS).filter((c) => HEX_COLOR_PATTERN.test(c));
const playerNameArb = fc.string({ minLength: 1, maxLength: 16 }).filter((s) => s.trim().length > 0);
const finiteEstimateArb = fc.double({
  min: -1e12,
  max: 1e12,
  noNaN: true,
  noDefaultInfinity: true,
});

const joinRpcArb: fc.Arbitrary<ClientRpc> = fc.record({
  v: fc.constant(1 as const),
  roomId: fc.stringMatching(/^[A-Z0-9]{6}$/),
  deviceId: safeIdArb,
  seq: fc.integer({ min: 1, max: 1_000_000 }),
  authToken: fc.option(fc.stringMatching(/^[a-zA-Z0-9_]{8,24}$/), { nil: undefined }),
  type: fc.constant('JOIN_DEVICE' as const),
  transport: fc.constantFrom('webrtc' as const, 'qr' as const),
  label: fc.string({ minLength: 1, maxLength: 24 }),
  players: fc.array(
    fc.record({
      id: fc.option(safeIdArb, { nil: undefined }),
      name: playerNameArb,
      color: hexColorArb,
    }),
    { minLength: 1, maxLength: 6 },
  ),
});

const submitBetsRpcArb: fc.Arbitrary<SubmitBetsRpc> = fc.record({
  v: fc.constant(1 as const),
  roomId: fc.stringMatching(/^[A-Z0-9]{6}$/),
  deviceId: safeIdArb,
  round: fc.integer({ min: 1, max: 10 }),
  seq: fc.integer({ min: 1, max: 1_000_000 }),
  authToken: fc.option(fc.stringMatching(/^[a-zA-Z0-9_]{8,24}$/), { nil: undefined }),
  type: fc.constant('SUBMIT_BETS' as const),
  entries: fc.array(
    fc.record({
      playerId: safeIdArb,
      choice: fc.constantFrom('TRUE', 'FALSE', 'MORE', 'LESS', 'A', 'B', 'C', 'D', 'S0', 'S1'),
      token: fc.integer({ min: 1, max: 10 }),
    }),
    { minLength: 1, maxLength: 6 },
  ),
});

const submitEstimatesRpcArb: fc.Arbitrary<ClientRpc> = fc.record({
  v: fc.constant(1 as const),
  roomId: fc.stringMatching(/^[A-Z0-9]{6}$/),
  deviceId: safeIdArb,
  round: fc.integer({ min: 1, max: 10 }),
  seq: fc.integer({ min: 1, max: 1_000_000 }),
  authToken: fc.option(fc.stringMatching(/^[a-zA-Z0-9_]{8,24}$/), { nil: undefined }),
  type: fc.constant('SUBMIT_ESTIMATES' as const),
  entries: fc.array(
    fc.record({
      playerId: safeIdArb,
      value: finiteEstimateArb,
      display: fc.string({ minLength: 1, maxLength: 16 }),
    }),
    { minLength: 1, maxLength: 6 },
  ),
});

// ---------------------------------------------------------------------------
// 1. QR Codec & SDP Codec Property Tests
// ---------------------------------------------------------------------------

describe('property-based: qrCodec & sdpCodec', () => {
  it('round-trips arbitrary JOIN_DEVICE, SUBMIT_ESTIMATES, and SUBMIT_BETS RPCs', () => {
    fc.assert(
      fc.property(
        fc.oneof(joinRpcArb, submitEstimatesRpcArb, submitBetsRpcArb),
        (rpc) => {
          const encoded = encodeRpcQr(rpc);
          expect(encoded.startsWith('E1:')).toBe(true);
          const decoded = decodeRpcQr(encoded);
          // Normalize -0 vs +0 in JSON round-trip
          const normalize = (v: unknown) => JSON.parse(JSON.stringify(v));
          expect(normalize(decoded)).toEqual(normalize(rpc));
        },
      ),
      { numRuns: 150 },
    );
  });

  it('never leaks plaintext choice or roomId in E1: obfuscated bet QRs and varies by salt', () => {
    fc.assert(
      fc.property(submitBetsRpcArb, (rpc) => {
        const s1 = new Uint8Array([1, 2, 3, 4]);
        const s2 = new Uint8Array([9, 8, 7, 6]);
        const e1 = encodeRpcQr(rpc, s1);
        const e2 = encodeRpcQr(rpc, s2);
        expect(e1).not.toBe(e2);
        expect(e1).not.toContain(rpc.roomId);
        for (const entry of rpc.entries) {
          if (entry.choice.length >= 4) {
            expect(e1).not.toContain(entry.choice);
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it('round-trips arbitrary HostSnapshots including numberLine, reveal overrides, and >30 custom tokens', () => {
    fc.assert(
      fc.property(
        fc.record({
          roomId: fc.stringMatching(/^[A-Z0-9]{6}$/),
          rev: fc.integer({ min: 1, max: 9999 }),
          round: fc.integer({ min: 1, max: 10 }),
          customBigSet: fc.boolean(),
          overridden: fc.boolean(),
        }),
        ({ roomId, rev, round, customBigSet, overridden }) => {
          const tokenValues = customBigSet
            ? Array.from({ length: 32 }, (_, i) => i + 1)
            : [...DEFAULT_TOKEN_VALUES];
          const players = [
            {
              id: 'p_0',
              name: 'Alice',
              color: PLAYER_COLORS[0],
              deviceId: 'd_0',
              usedTokens: customBigSet ? [1, 31, 32] : [1, 10],
              score: 10,
            },
            {
              id: 'p_1',
              name: 'Bob',
              color: PLAYER_COLORS[1],
              deviceId: 'd_1',
              usedTokens: [2],
              score: 0,
            },
          ];
          const nl = buildNumberLine([
            { playerId: 'p_0', value: 1_000_000, display: '1M' },
            { playerId: 'p_1', value: 1_000_001, display: '1M' },
          ]);
          const snap: HostSnapshot = {
            v: 1,
            roomId,
            rev,
            round,
            phase: 'reveal',
            mode: 'number_line',
            config: { totalRounds: 10, tokenValues },
            readerPlayerId: 'p_0',
            players,
            lockedPlayerIds: [],
            numberLine: nl,
            reveal: {
              correctAnswer: '1000000',
              correctNumber: 1_000_000,
              outcomes: {
                p_0: { choice: 'S1', token: 10, correct: true, overridden },
                p_1: { choice: 'S2', token: 2, correct: false, overridden: false },
              },
            },
          };
          const decoded = decodeRpcQr(encodeRpcQr(snap));
          expect(decoded).toEqual(snap);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('round-trips arbitrary HostSnapshots cleanly', () => {
    fc.assert(
      fc.property(
        fc.record({
          roomId: fc.stringMatching(/^[A-Z0-9]{6}$/),
          rev: fc.integer({ min: 1, max: 9999 }),
          round: fc.integer({ min: 0, max: 10 }),
          phase: fc.constantFrom(...VALID_PHASES),
          mode: fc.option(fc.constantFrom(...VALID_ROUND_MODES), { nil: null }),
          playerCount: fc.integer({ min: 1, max: 8 }),
        }),
        ({ roomId, rev, round, phase, mode, playerCount }) => {
          const players = Array.from({ length: playerCount }, (_, i) => ({
            id: `p_${i}`,
            name: `P${i}`,
            color: PLAYER_COLORS[i % PLAYER_COLORS.length]!,
            deviceId: `d_${i % 3}`,
            usedTokens: DEFAULT_TOKEN_VALUES.slice(0, round % 10),
            score: i * 5,
          }));
          const snap: HostSnapshot = {
            v: 1,
            roomId,
            rev,
            round,
            phase,
            mode,
            config: { totalRounds: 10, tokenValues: [...DEFAULT_TOKEN_VALUES] },
            readerPlayerId: players[0]!.id,
            players,
            lockedPlayerIds: [players[0]!.id],
            numberLine: null,
            reveal: null,
          };
          const decoded = decodeRpcQr(encodeRpcQr(snap));
          expect(decoded).toEqual(snap);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('never throws non-Error or hangs on arbitrary fuzzed E1:/W1: inputs', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 300 }),
          fc.string({ maxLength: 200 }).map((s) => `E1:${s}`),
          fc.string({ maxLength: 200 }).map((s) => `W1:${s}`),
        ),
        (fuzz) => {
          try {
            decodeRpcQr(fuzz);
          } catch (err) {
            expect(err).toBeInstanceOf(Error);
          }
          try {
            decompressSdp(fuzz);
          } catch (err) {
            expect(err).toBeInstanceOf(Error);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('blocks CRLF injection across all W1: SDP fields and clamps Firefox max-message-size', () => {
    const validFp = 'AA:'.repeat(31) + 'AA';
    const encodeRaw = (obj: Record<string, unknown>) =>
      `W1:${btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;

    fc.assert(
      fc.property(
        fc.constantFrom('u', 'p', 'f', 's', 'm'),
        fc.constantFrom('abc\r\na=evil:1', 'abc\na=setup:passive', 'bad val', ''),
        (field, evil) => {
          const base: Record<string, unknown> = {
            t: 'o',
            u: 'AbCd',
            p: 'abcdefghijklmnopqrstuvwx',
            f: validFp,
            s: 'actpass',
            m: '0',
            c: ['1 1 udp 2122260223 192.168.1.5 54321 typ host'],
          };
          base[field] = evil;
          expect(() => decompressSdp(encodeRaw(base))).toThrow();
        },
      ),
    );

    const firefoxOffer = [
      'v=0',
      'a=ice-ufrag:AbCd',
      'a=ice-pwd:1234567890abcdefghijklmn',
      `a=fingerprint:sha-256 ${validFp}`,
      'a=setup:actpass',
      'a=mid:0',
      'a=sctp-port:5000',
      'a=max-message-size:1073741823',
      'a=candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host',
    ].join('\r\n');
    const compressed = compressSdp({ type: 'offer', sdp: firefoxOffer });
    const restored = decompressSdp(compressed);
    expect(restored.sdp).toContain('a=max-message-size:16777216');
  });

  it('compressSdp rejects offers with only TCP or loopback candidates', () => {
    const tcpOnlySdp = [
      'v=0',
      'a=ice-ufrag:AbCd',
      'a=ice-pwd:1234567890abcdefghijklmn',
      'a=fingerprint:sha-256 ' + 'AA:'.repeat(31) + 'AA',
      'a=setup:actpass',
      'a=candidate:1 1 tcp 1518280447 192.168.1.5 9 typ host tcptype active',
      'a=candidate:2 1 udp 2122260223 127.0.0.1 54321 typ host',
    ].join('\r\n');
    expect(() => compressSdp({ type: 'offer', sdp: tcpOnlySdp })).toThrow(/No local Wi-Fi UDP/);
  });
});

// ---------------------------------------------------------------------------
// 2. Smart Number Parser Property Tests
// ---------------------------------------------------------------------------

describe('property-based: parseSmartNumber', () => {
  it('never returns NaN, Infinity, or -0 for any fuzz string', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 100 }), (raw) => {
        const res = parseSmartNumber(raw);
        if (res !== null) {
          expect(Number.isFinite(res.value)).toBe(true);
          expect(Object.is(res.value, -0)).toBe(false);
          expect(typeof res.display).toBe('string');
        }
      }),
      { numRuns: 300 },
    );
  });

  it('round-trips finite formatted integers and decimals accurately', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1e7, max: 1e7, noNaN: true, noDefaultInfinity: true }),
        (n) => {
          const formatted = n.toFixed(3);
          const parsed = parseSmartNumber(formatted);
          expect(parsed?.value).toBeCloseTo(Number(formatted), 6);
          expect(typeof formatNumberCompact(n)).toBe('string');
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Number Line Interval Property Tests
// ---------------------------------------------------------------------------

describe('property-based: buildNumberLine & interval scoring', () => {
  it('always produces strictly ascending markers, k+1 slots, and universal coverage', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            playerId: fc.constantFrom('p1', 'p2', 'p3', 'p4', 'p5', 'p6'),
            value: fc.double({ min: -1e9, max: 1e9, noNaN: true, noDefaultInfinity: true }),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.double({ min: -1e10, max: 1e10, noNaN: true, noDefaultInfinity: true }),
        (items, actual) => {
          // Deduplicate by playerId (one estimate per player)
          const byPlayer = new Map<string, EstimateEntry>();
          for (const item of items) {
            byPlayer.set(item.playerId, {
              playerId: item.playerId,
              value: item.value,
              display: formatNumberCompact(item.value),
            });
          }
          const entries = [...byPlayer.values()];
          const nl = buildNumberLine(entries);

          // Strictly ascending markers
          for (let i = 1; i < nl.markers.length; i++) {
            expect(nl.markers[i]!.value).toBeGreaterThan(nl.markers[i - 1]!.value);
          }

          // Every player appears exactly once across all markers
          const seenPlayers = nl.markers.flatMap((m) => m.playerIds);
          expect(seenPlayers.length).toBe(entries.length);
          expect(new Set(seenPlayers).size).toBe(entries.length);

          // k+1 ordered slots
          expect(nl.slots.length).toBe(nl.markers.length + 1);

          // At least one slot ALWAYS wins for any finite actual value
          const winners = nl.slots.filter((s) => isNumberLineSlotWinning(s, actual));
          expect(winners.length).toBeGreaterThanOrEqual(1);
          // Strictly interior/exterior values match exactly 1 slot; exact marker hits match 2
          const onMarker = nl.markers.some((m) => m.value === actual);
          expect(winners.length).toBe(onMarker ? 2 : 1);
        },
      ),
      { numRuns: 150 },
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Stateful Reducer Model-Based Property Test (fc.commands)
// ---------------------------------------------------------------------------

interface RoomModel {
  state: RoomState;
  seqByDevice: Record<string, number>;
}

function assertInvariants(state: RoomState, prevRev: number): void {
  expect(state.rev).toBeGreaterThanOrEqual(prevRev);

  for (const p of state.players) {
    // score === sum(keptTokens)
    const sumKept = p.keptTokens.reduce((a, b) => a + b, 0);
    expect(p.score).toBe(sumKept);

    // No duplicate used tokens
    expect(new Set(p.usedTokens).size).toBe(p.usedTokens.length);

    // kept ∩ discarded === ∅ and kept ∪ discarded === used
    const keptSet = new Set(p.keptTokens);
    const discSet = new Set(p.discardedTokens);
    for (const tok of keptSet) expect(discSet.has(tok)).toBe(false);
    expect(keptSet.size + discSet.size).toBe(p.usedTokens.length);
  }

  // Unique color invariant across all players at the table (case-insensitive)
  const colorSet = new Set(state.players.map((p) => p.color.toLowerCase()));
  expect(colorSet.size).toBe(state.players.length);

  // Snapshot MUST NEVER leak secret estimates/bets or deviceSecrets
  const snap = buildHostSnapshot(state);
  const snapJson = JSON.stringify(snap);
  expect(snapJson).not.toContain('deviceSecrets');
  if (state.phase === 'bet') {
    expect(snap.reveal).toBeNull();
    expect('bets' in (snap as unknown as Record<string, unknown>)).toBe(false);
    expect(snapJson).not.toContain('"token"');
    if (snap.lockedChoices) {
      for (const [pid, choice] of Object.entries(snap.lockedChoices)) {
        expect(snap.lockedPlayerIds).toContain(pid);
        expect(choice).toBe(state.activeRound.bets[pid]!.choice);
      }
    }
  } else {
    expect(snap.lockedChoices).toBeUndefined();
  }
  if (state.phase === 'estimate') {
    expect(snap.numberLine).toBeNull();
    expect(snap.reveal).toBeNull();
  }
}

class HostAddSeatCmd implements fc.Command<RoomModel, {}> {
  constructor(readonly name: string) {}
  check(): boolean {
    return true;
  }
  run(m: RoomModel): void {
    const prevRev = m.state.rev;
    m.state = addHostLocalPlayer(m.state, this.name);
    assertInvariants(m.state, prevRev);
  }
  toString(): string {
    return `HostAddSeat(${this.name})`;
  }
}

class RemoteJoinCmd implements fc.Command<RoomModel, {}> {
  constructor(readonly devIdx: number, readonly seatCount: number) {}
  check(): boolean {
    return true;
  }
  run(m: RoomModel): void {
    const prevRev = m.state.rev;
    const deviceId = `d_rem${this.devIdx}`;
    const seq = (m.seqByDevice[deviceId] ?? 0) + 1;
    m.seqByDevice[deviceId] = seq;
    const prevPlayers = m.state.players.map((p) => p.id);
    const wasStarted = m.state.phase !== 'lobby';
    const res = applyClientRpc(m.state, {
      v: 1,
      roomId: m.state.roomId,
      deviceId,
      seq,
      authToken: `secret_tok_${this.devIdx}`,
      type: 'JOIN_DEVICE',
      transport: this.devIdx % 2 === 0 ? 'webrtc' : 'qr',
      label: `Phone ${this.devIdx}`,
      players: Array.from({ length: this.seatCount }, (_, i) => ({
        id: `p_r${this.devIdx}_${i}`,
        name: `R${this.devIdx}_${i}`,
        color: PLAYER_COLORS[i % PLAYER_COLORS.length]!,
      })),
    });
    if (wasStarted && !res.accepted) {
      // Locked player phones MUST NOT mutate seats after Round 1 starts
      expect(res.state.players.map((p) => p.id)).toEqual(prevPlayers);
    }
    m.state = res.state;
    assertInvariants(m.state, prevRev);
  }
  toString(): string {
    return `RemoteJoin(d${this.devIdx}, ${this.seatCount})`;
  }
}

class PlayRoundCmd implements fc.Command<RoomModel, {}> {
  constructor(readonly modeIdx: number, readonly overrideFirst: boolean) {}
  check(m: Readonly<RoomModel>): boolean {
    return m.state.phase !== 'finished';
  }
  run(m: RoomModel): void {
    const prevRev = m.state.rev;
    if (m.state.phase === 'lobby') {
      m.state = startGame(m.state);
    }
    const mode = VALID_ROUND_MODES[this.modeIdx % VALID_ROUND_MODES.length]!;
    if (m.state.phase === 'mode_select') {
      m.state = selectRoundMode(m.state, mode);
    }
    if (m.state.phase === 'estimate') {
      const hostEntries = m.state.players
        .filter((p) => p.deviceId === m.state.hostDeviceId)
        .map((p, i) => ({ playerId: p.id, value: (i + 1) * 10, display: String((i + 1) * 10) }));
      if (hostEntries.length > 0) m.state = submitHostLocalEstimates(m.state, hostEntries);

      // Remote devices submit their own batches
      const remoteDevs = new Set(
        m.state.players.filter((p) => p.deviceId !== m.state.hostDeviceId).map((p) => p.deviceId),
      );
      for (const devId of remoteDevs) {
        const seats = m.state.players.filter((p) => p.deviceId === devId);
        const seq = (m.seqByDevice[devId] ?? 0) + 1;
        m.seqByDevice[devId] = seq;
        const devIdx = Number(devId.replace('d_rem', ''));
        const res = applyClientRpc(m.state, {
          v: 1,
          roomId: m.state.roomId,
          deviceId: devId,
          round: m.state.round,
          seq,
          authToken: `secret_tok_${devIdx}`,
          type: 'SUBMIT_ESTIMATES',
          entries: seats.map((p, i) => ({ playerId: p.id, value: 100 + i * 20, display: String(100 + i * 20) })),
        });
        expect(res.accepted).toBe(true);
        m.state = res.state;
      }
      assertInvariants(m.state, prevRev);
      m.state = revealEstimates(m.state);
      m.state = startNumberLineBetting(m.state);
    }

    if (m.state.phase === 'bet') {
      const activeMode = m.state.activeRound.mode!;
      const pickChoice = () =>
        activeMode === 'number_line'
          ? m.state.activeRound.numberLine!.slots[0]!.id
          : MODE_CHOICES[activeMode][0]!.value;

      const pickToken = (used: number[]) =>
        m.state.config.tokenValues.find((t) => !used.includes(t));

      const hostBets = m.state.players
        .filter((p) => p.deviceId === m.state.hostDeviceId)
        .map((p) => ({ p, tok: pickToken(p.usedTokens) }))
        .filter((x) => x.tok !== undefined)
        .map((x) => ({ playerId: x.p.id, choice: pickChoice(), token: x.tok! }));
      if (hostBets.length > 0) m.state = submitHostLocalBets(m.state, hostBets);

      const remoteDevs = new Set(
        m.state.players.filter((p) => p.deviceId !== m.state.hostDeviceId).map((p) => p.deviceId),
      );
      for (const devId of remoteDevs) {
        const seats = m.state.players
          .filter((p) => p.deviceId === devId)
          .map((p) => ({ p, tok: pickToken(p.usedTokens) }))
          .filter((x) => x.tok !== undefined);
        if (seats.length === 0) continue;
        const seq = (m.seqByDevice[devId] ?? 0) + 1;
        m.seqByDevice[devId] = seq;
        const devIdx = Number(devId.replace('d_rem', ''));
        const res = applyClientRpc(m.state, {
          v: 1,
          roomId: m.state.roomId,
          deviceId: devId,
          round: m.state.round,
          seq,
          authToken: `secret_tok_${devIdx}`,
          type: 'SUBMIT_BETS',
          entries: seats.map((x) => ({
            playerId: x.p.id,
            choice: pickChoice().toLowerCase(), // exercise case normalization too!
            token: x.tok!,
          })),
        });
        expect(res.accepted).toBe(true);
        m.state = res.state;
      }

      assertInvariants(m.state, prevRev);
      m.state =
        activeMode === 'number_line'
          ? revealRound(m.state, '50', 50)
          : revealRound(m.state, MODE_CHOICES[activeMode][0]!.value);
    }

    if (m.state.phase === 'reveal') {
      if (this.overrideFirst && m.state.players[0]) {
        m.state = toggleFriendshipOverride(m.state, m.state.players[0].id);
      }
      m.state = commitRoundAndAdvance(m.state);
    }
    assertInvariants(m.state, prevRev);
  }
  toString(): string {
    return `PlayRound(mode=${this.modeIdx}, override=${this.overrideFirst})`;
  }
}

class TakeOverCmd implements fc.Command<RoomModel, {}> {
  check(m: Readonly<RoomModel>): boolean {
    return m.state.players.some((p) => p.deviceId !== m.state.hostDeviceId);
  }
  run(m: RoomModel): void {
    const prevRev = m.state.rev;
    const victim = m.state.players.find((p) => p.deviceId !== m.state.hostDeviceId);
    if (!victim) return;
    const beforeScore = victim.score;
    const beforeUsed = [...victim.usedTokens];
    m.state = takeOverPlayerOnHost(m.state, victim.id);
    const after = m.state.players.find((p) => p.id === victim.id)!;
    expect(after.deviceId).toBe(m.state.hostDeviceId);
    expect(after.score).toBe(beforeScore);
    expect(after.usedTokens).toEqual(beforeUsed);
    assertInvariants(m.state, prevRev);
  }
  toString(): string {
    return 'TakeOver()';
  }
}

class HotSwapTransportCmd implements fc.Command<RoomModel, {}> {
  check(m: Readonly<RoomModel>): boolean {
    return Object.values(m.state.devices).some((d) => !d.isHost);
  }
  run(m: RoomModel): void {
    const prevRev = m.state.rev;
    const dev = Object.values(m.state.devices).find((d) => !d.isHost);
    if (!dev) return;
    m.state = setDeviceTransport(m.state, dev.id, dev.transport === 'webrtc' ? 'qr' : 'webrtc');
    assertInvariants(m.state, prevRev);
  }
  toString(): string {
    return 'HotSwapTransport()';
  }
}

describe('property-based: stateful room reducer invariants', () => {
  it('maintains all score, token, masking, and seat-lock invariants across random game histories', () => {
    const cmdArb = fc.commands(
      [
        fc.constantFrom('Alice', 'Bob', 'Carol', 'Dave').map((n) => new HostAddSeatCmd(n)),
        fc
          .tuple(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 2 }))
          .map(([d, c]) => new RemoteJoinCmd(d, c)),
        fc
          .tuple(fc.integer({ min: 0, max: 3 }), fc.boolean())
          .map(([m, o]) => new PlayRoundCmd(m, o)),
        fc.constant(new TakeOverCmd()),
        fc.constant(new HotSwapTransportCmd()),
      ],
      { maxCommands: 16 },
    );

    fc.assert(
      fc.property(cmdArb, (cmds) => {
        const model: RoomModel = {
          state: createInitialRoom('Host'),
          seqByDevice: {},
        };
        fc.modelRun(() => ({ model, real: {} }), cmds);
      }),
      { numRuns: 80 },
    );
  });
});
