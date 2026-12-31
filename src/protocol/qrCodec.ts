import { formatNumberCompact } from '../engine/numberParser';
import { buildSlotsFromMarkers, disambiguateMarkerDisplays } from '../engine/scoring';
import {
  DEFAULT_TOKEN_VALUES,
  HEX_COLOR_PATTERN,
  MAX_NAME_LENGTH,
  MAX_PLAYERS_PER_ROOM,
  MAX_SEATS_PER_DEVICE,
  MAX_TOKEN_VALUE,
  VALID_PHASES,
  VALID_ROUND_MODES,
  hasOwn,
  isSafeId,
  type ClientRpc,
  type HostSnapshot,
  type Phase,
  type RemoteTransportKind,
  type RoundMode,
} from '../engine/types';
import { base64UrlToBytes, bytesToBase64Url, decodeUtf8Fatal, encodeUtf8 } from './base64url';
import { isOversizedQrLink, parseQrLinkOrToken } from './qrLink';
import { decompressSdp } from './sdpCodec';

export { SDP_QR_PREFIX, compressSdp, decompressSdp } from './sdpCodec';

export const RPC_QR_PREFIX = 'E1:';
export const COMBINED_QR_PREFIX = 'C1:';
const MAX_RPC_QR_LENGTH = 16384;
const MAX_COMBINED_QR_LENGTH = 20480;

// ---------------------------------------------------------------------------
// Deterministic xorshift32 PRNG & Base64url helpers (casual anti-peek obfuscation)
// NOTE: This is NOT cryptographic encryption — it prevents bare eyes and normal
// camera apps from reading "TRUE"/"10" and gives identical bets distinct QRs.
// ---------------------------------------------------------------------------

function xorshift32(seed: number): () => number {
  let x = seed >>> 0;
  if (x === 0) x = 0x6d2b79f5;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 0;
  };
}

function randomSaltBytes(): Uint8Array {
  const salt = new Uint8Array(4);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(salt);
  } else {
    for (let i = 0; i < 4; i++) salt[i] = Math.floor(Math.random() * 256);
    const t = Date.now() & 0xffff;
    salt[2] = (salt[2]! ^ (t & 0xff)) & 0xff;
    salt[3] = (salt[3]! ^ ((t >>> 8) & 0xff)) & 0xff;
  }
  return salt;
}

function saltToSeed(salt: Uint8Array): number {
  return (((salt[0]! << 24) | (salt[1]! << 16) | (salt[2]! << 8) | salt[3]!) >>> 0);
}

function xorWithSalt(data: Uint8Array, salt: Uint8Array): Uint8Array {
  const next = xorshift32(saltToSeed(salt));
  const out = new Uint8Array(data.length);
  let word = 0;
  for (let i = 0; i < data.length; i++) {
    if ((i & 3) === 0) word = next();
    const mask = (word >>> ((i & 3) * 8)) & 0xff;
    out[i] = data[i]! ^ mask;
  }
  return out;
}

const PHASE_TO_SHORT: Record<Phase, string> = {
  lobby: 'l',
  mode_select: 'm',
  estimate: 'e',
  estimate_reveal: 'er',
  bet: 'b',
  reveal: 'r',
  finished: 'f',
};
const SHORT_TO_PHASE = new Map<string, Phase>(
  Object.entries(PHASE_TO_SHORT).map(([k, v]) => [v, k as Phase]),
);

const MODE_TO_SHORT: Record<RoundMode, string> = {
  true_false: 'tf',
  more_or_less: 'ml',
  multiple_choice: 'mc',
  number_line: 'nl',
};
const SHORT_TO_MODE = new Map<string, RoundMode>(
  Object.entries(MODE_TO_SHORT).map(([k, v]) => [v, k as RoundMode]),
);

function isSafeInt(v: unknown, min = 0): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

const VALID_PHASE_SET = new Set<string>(VALID_PHASES);
const VALID_MODE_SET = new Set<string>(VALID_ROUND_MODES);

function packMessage(msg: ClientRpc | HostSnapshot): unknown {
  if ('type' in msg) {
    const auth = msg.authToken ?? '';
    if (msg.type === 'JOIN_DEVICE') {
      return [
        'j',
        msg.roomId,
        msg.deviceId,
        msg.seq,
        msg.transport === 'webrtc' ? 'w' : 'q',
        msg.label,
        msg.players.map((p) => (p.id ? [p.name, p.color, p.id] : [p.name, p.color])),
        auth,
        ...(msg.profileUpdate ? [1] : []),
      ];
    }
    if (msg.type === 'UPDATE_PROFILE') {
      return [
        'u',
        msg.roomId,
        msg.deviceId,
        msg.seq,
        msg.players.map((p) => [p.id, p.name, p.color]),
        auth,
      ];
    }
    if (msg.type === 'SUBMIT_ESTIMATES') {
      return [
        'e',
        msg.roomId,
        msg.deviceId,
        msg.round,
        msg.seq,
        msg.entries.map((x) => [x.playerId, x.value, x.display]),
        auth,
        ...(msg.gameNumber !== undefined ? [msg.gameNumber] : []),
      ];
    }
    return [
      'b',
      msg.roomId,
      msg.deviceId,
      msg.round,
      msg.seq,
      msg.entries.map((x) => [x.playerId, x.choice, x.token]),
      auth,
      ...(msg.gameNumber !== undefined ? [msg.gameNumber] : []),
    ];
  }

  // HostSnapshot — compact wire tuple using player indices, bitmask usedTokens,
  // and omitting derivable marker.display & slot.id/slot.label.
  const idToIdx = new Map(msg.players.map((p, i) => [p.id, i]));
  const isDefaultTokens =
    msg.config.tokenValues.length === DEFAULT_TOKEN_VALUES.length &&
    msg.config.tokenValues.every((v, i) => v === DEFAULT_TOKEN_VALUES[i]);

  const packUsedTokens = (used: number[]): number | number[] => {
    if (msg.config.tokenValues.length <= 30) {
      let mask = 0;
      for (const tok of used) {
        const bit = msg.config.tokenValues.indexOf(tok);
        if (bit >= 0) mask |= 1 << bit;
      }
      return mask;
    }
    return used;
  };

  const nl = msg.numberLine
    ? msg.numberLine.markers.map((m) => [
        m.value,
        m.playerIds.map((pid) => idToIdx.get(pid) ?? -1),
      ])
    : null;

  const rev = msg.reveal
    ? [
        msg.reveal.correctAnswer,
        msg.reveal.correctNumber ?? null,
        Object.entries(msg.reveal.outcomes).map(([pid, o]) => [
          idToIdx.get(pid) ?? -1,
          o.choice,
          o.token,
          (o.correct ? 1 : 0) | (o.overridden ? 2 : 0),
        ]),
      ]
    : null;

  const cfgWire = isDefaultTokens
    ? msg.config.totalRounds === 10
      ? 0
      : msg.config.totalRounds
    : [msg.config.totalRounds, msg.config.tokenValues];

  const baseTuple: unknown[] = [
    's',
    msg.roomId,
    msg.rev,
    msg.round,
    PHASE_TO_SHORT[msg.phase],
    msg.mode ? MODE_TO_SHORT[msg.mode] : null,
    cfgWire,
    msg.readerPlayerId ? idToIdx.get(msg.readerPlayerId) ?? -1 : -1,
    msg.players.map((p) => [
      p.id,
      p.name,
      p.color,
      p.deviceId,
      packUsedTokens(p.usedTokens),
      p.score,
    ]),
    msg.lockedPlayerIds.map((pid) => idToIdx.get(pid) ?? -1),
    nl,
    rev,
  ];
  const hasWins = Boolean(
    msg.tableWins &&
      msg.players.some((p) => (msg.tableWins![p.id] ?? 0) > 0),
  );
  const gameNumber = msg.gameNumber && msg.gameNumber > 1 ? msg.gameNumber : undefined;
  const hasLockedChoices =
    msg.phase === 'bet' &&
    Boolean(msg.lockedChoices) &&
    msg.lockedPlayerIds.length > 0 &&
    msg.lockedPlayerIds.some((pid) => Boolean(msg.lockedChoices?.[pid]));
  if (gameNumber !== undefined || hasWins || hasLockedChoices) {
    baseTuple.push(gameNumber ?? 1);
    if (hasWins && msg.tableWins) {
      baseTuple.push(msg.players.map((p) => msg.tableWins![p.id] ?? 0));
    } else if (hasLockedChoices) {
      baseTuple.push(null);
    }
    if (hasLockedChoices && msg.lockedChoices) {
      baseTuple.push(msg.lockedPlayerIds.map((pid) => msg.lockedChoices![pid] ?? ''));
    }
  }
  return baseTuple;
}

function unpackMessage(raw: unknown): ClientRpc | HostSnapshot {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Malformed QR RPC payload.');
  }
  const kind = raw[0];

  if (kind === 'j') {
    if (raw.length < 7 || raw.length > 9) throw new Error('Invalid JOIN_DEVICE tuple.');
    const [, roomId, deviceId, seq, t, label, players, authRaw, profileUpdateRaw] = raw;
    if (typeof roomId !== 'string' || !roomId || roomId.length > 12) {
      throw new Error('Invalid roomId in JOIN_DEVICE.');
    }
    if (!isSafeId(deviceId)) throw new Error('Invalid deviceId in JOIN_DEVICE.');
    if (!isSafeInt(seq, 1)) throw new Error('Invalid seq in JOIN_DEVICE.');
    if (t !== 'w' && t !== 'q') throw new Error('Invalid transport in JOIN_DEVICE.');
    if (typeof label !== 'string' || label.length > 64) {
      throw new Error('Invalid label in JOIN_DEVICE.');
    }
    if (!Array.isArray(players) || players.length === 0 || players.length > MAX_SEATS_PER_DEVICE) {
      throw new Error('Invalid players array in JOIN_DEVICE.');
    }
    const authToken = authRaw === undefined || authRaw === '' ? undefined : authRaw;
    if (authToken !== undefined && (typeof authToken !== 'string' || authToken.length > 64)) {
      throw new Error('Invalid authToken in JOIN_DEVICE.');
    }
    if (profileUpdateRaw !== undefined && profileUpdateRaw !== 0 && profileUpdateRaw !== 1) {
      throw new Error('Invalid profileUpdate flag in JOIN_DEVICE.');
    }

    const transport: RemoteTransportKind = t === 'w' ? 'webrtc' : 'qr';
    return {
      v: 1,
      roomId,
      deviceId,
      seq,
      ...(authToken ? { authToken } : {}),
      type: 'JOIN_DEVICE',
      transport,
      label,
      players: players.map((p) => {
        if (!Array.isArray(p) || (p.length !== 2 && p.length !== 3)) {
          throw new Error('Invalid player tuple in JOIN_DEVICE.');
        }
        const [name, color, id] = p;
        if (typeof name !== 'string' || name.length > MAX_NAME_LENGTH) {
          throw new Error('Invalid player name in JOIN_DEVICE.');
        }
        if (typeof color !== 'string' || !HEX_COLOR_PATTERN.test(color)) {
          throw new Error('Invalid player color in JOIN_DEVICE.');
        }
        if (id !== undefined) {
          if (!isSafeId(id)) throw new Error('Invalid player id in JOIN_DEVICE.');
          return { name, color, id };
        }
        return { name, color };
      }),
      ...(profileUpdateRaw === 1 ? { profileUpdate: true } : {}),
    };
  }

  if (kind === 'u') {
    if (raw.length < 5 || raw.length > 6) throw new Error('Invalid UPDATE_PROFILE tuple.');
    const [, roomId, deviceId, seq, players, authRaw] = raw;
    if (typeof roomId !== 'string' || !roomId || roomId.length > 12) {
      throw new Error('Invalid roomId in UPDATE_PROFILE.');
    }
    if (!isSafeId(deviceId)) throw new Error('Invalid deviceId in UPDATE_PROFILE.');
    if (!isSafeInt(seq, 1)) throw new Error('Invalid seq in UPDATE_PROFILE.');
    if (!Array.isArray(players) || players.length === 0 || players.length > MAX_SEATS_PER_DEVICE) {
      throw new Error('Invalid players array in UPDATE_PROFILE.');
    }
    const authToken = authRaw === undefined || authRaw === '' ? undefined : authRaw;
    if (authToken !== undefined && (typeof authToken !== 'string' || authToken.length > 64)) {
      throw new Error('Invalid authToken in UPDATE_PROFILE.');
    }
    return {
      v: 1,
      roomId,
      deviceId,
      seq,
      ...(authToken ? { authToken } : {}),
      type: 'UPDATE_PROFILE',
      players: players.map((p) => {
        if (!Array.isArray(p) || p.length !== 3) {
          throw new Error('Invalid player tuple in UPDATE_PROFILE.');
        }
        const [id, name, color] = p;
        if (!isSafeId(id)) throw new Error('Invalid player id in UPDATE_PROFILE.');
        if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME_LENGTH) {
          throw new Error('Invalid player name in UPDATE_PROFILE.');
        }
        if (typeof color !== 'string' || !HEX_COLOR_PATTERN.test(color)) {
          throw new Error('Invalid player color in UPDATE_PROFILE.');
        }
        return { id, name, color };
      }),
    };
  }

  if (kind === 'e') {
    if (raw.length < 6 || raw.length > 8) throw new Error('Invalid SUBMIT_ESTIMATES tuple.');
    const [, roomId, deviceId, round, seq, entries, authRaw, gameNumRaw] = raw;
    if (typeof roomId !== 'string' || !roomId || roomId.length > 12) {
      throw new Error('Invalid roomId in SUBMIT_ESTIMATES.');
    }
    if (!isSafeId(deviceId)) throw new Error('Invalid deviceId in SUBMIT_ESTIMATES.');
    if (!isSafeInt(round, 1)) throw new Error('Invalid round in SUBMIT_ESTIMATES.');
    if (!isSafeInt(seq, 1)) throw new Error('Invalid seq in SUBMIT_ESTIMATES.');
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_SEATS_PER_DEVICE) {
      throw new Error('Invalid entries in SUBMIT_ESTIMATES.');
    }
    const authToken = authRaw === undefined || authRaw === '' ? undefined : authRaw;
    if (authToken !== undefined && (typeof authToken !== 'string' || authToken.length > 64)) {
      throw new Error('Invalid authToken in SUBMIT_ESTIMATES.');
    }
    if (gameNumRaw !== undefined && !isSafeInt(gameNumRaw, 1)) {
      throw new Error('Invalid gameNumber in SUBMIT_ESTIMATES.');
    }

    return {
      v: 1,
      roomId,
      deviceId,
      ...(gameNumRaw !== undefined ? { gameNumber: gameNumRaw } : {}),
      round,
      seq,
      ...(authToken ? { authToken } : {}),
      type: 'SUBMIT_ESTIMATES',
      entries: entries.map((x) => {
        if (!Array.isArray(x) || x.length !== 3) {
          throw new Error('Invalid estimate tuple.');
        }
        const [playerId, value, display] = x;
        if (!isSafeId(playerId) || !isFiniteNum(value) || typeof display !== 'string' || display.length > 32) {
          throw new Error('Invalid estimate entry values.');
        }
        return { playerId, value, display };
      }),
    };
  }

    if (kind === 'b') {
    if (raw.length < 6 || raw.length > 8) throw new Error('Invalid SUBMIT_BETS tuple.');
    const [, roomId, deviceId, round, seq, entries, authRaw, gameNumRaw] = raw;
    if (typeof roomId !== 'string' || !roomId || roomId.length > 12) {
      throw new Error('Invalid roomId in SUBMIT_BETS.');
    }
    if (!isSafeId(deviceId)) throw new Error('Invalid deviceId in SUBMIT_BETS.');
    if (!isSafeInt(round, 1)) throw new Error('Invalid round in SUBMIT_BETS.');
    if (!isSafeInt(seq, 1)) throw new Error('Invalid seq in SUBMIT_BETS.');
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_SEATS_PER_DEVICE) {
      throw new Error('Invalid entries in SUBMIT_BETS.');
    }
    const authToken = authRaw === undefined || authRaw === '' ? undefined : authRaw;
    if (authToken !== undefined && (typeof authToken !== 'string' || authToken.length > 64)) {
      throw new Error('Invalid authToken in SUBMIT_BETS.');
    }
    if (gameNumRaw !== undefined && !isSafeInt(gameNumRaw, 1)) {
      throw new Error('Invalid gameNumber in SUBMIT_BETS.');
    }

    return {
      v: 1,
      roomId,
      deviceId,
      ...(gameNumRaw !== undefined ? { gameNumber: gameNumRaw } : {}),
      round,
      seq,
      ...(authToken ? { authToken } : {}),
      type: 'SUBMIT_BETS',
      entries: entries.map((x) => {
        if (!Array.isArray(x) || x.length !== 3) {
          throw new Error('Invalid bet tuple.');
        }
        const [playerId, choice, token] = x;
        if (
          !isSafeId(playerId) ||
          typeof choice !== 'string' ||
          !choice ||
          choice.length > 16 ||
          !isFiniteNum(token) ||
          token <= 0 ||
          token > MAX_TOKEN_VALUE
        ) {
          throw new Error('Invalid bet entry values.');
        }
        return { playerId, choice, token };
      }),
    };
  }

  if (kind === 's') {
    if (raw.length < 12 || raw.length > 15) throw new Error('Invalid HostSnapshot tuple.');
    const [
      ,
      roomId,
      rev,
      round,
      phaseShort,
      modeShort,
      cfgWire,
      readerIdx,
      playersRaw,
      lockedIdxs,
      nlMarkersRaw,
      revRaw,
      gameNumRaw,
      tableWinsRaw,
      lockedChoicesRaw,
    ] = raw;

    if (typeof roomId !== 'string' || !roomId || roomId.length > 12) {
      throw new Error('Invalid roomId in snapshot.');
    }
    if (!isSafeInt(rev, 1)) throw new Error('Invalid rev in snapshot.');
    if (!isSafeInt(round, 0)) throw new Error('Invalid round in snapshot.');
    if (typeof phaseShort !== 'string') throw new Error('Invalid phase in snapshot.');
    const phase = SHORT_TO_PHASE.get(phaseShort);
    if (!phase) throw new Error('Unknown phase in snapshot QR.');

    let mode: RoundMode | null = null;
    if (modeShort !== null) {
      if (typeof modeShort !== 'string') throw new Error('Invalid mode in snapshot.');
      const resolved = SHORT_TO_MODE.get(modeShort);
      if (!resolved) throw new Error('Unknown mode in snapshot.');
      mode = resolved;
    }

    let config: { totalRounds: number; tokenValues: number[] };
    if (typeof cfgWire === 'number') {
      if (!isSafeInt(cfgWire, 0) || cfgWire > DEFAULT_TOKEN_VALUES.length) {
        throw new Error('Invalid compact config in snapshot.');
      }
      config = {
        totalRounds: cfgWire === 0 ? 10 : cfgWire,
        tokenValues: [...DEFAULT_TOKEN_VALUES],
      };
    } else if (Array.isArray(cfgWire) && cfgWire.length === 2) {
      const [totalRounds, tokenValues] = cfgWire;
      if (
        !isSafeInt(totalRounds, 1) ||
        !Array.isArray(tokenValues) ||
        tokenValues.length === 0 ||
        tokenValues.length > 60 ||
        !tokenValues.every((n) => isFiniteNum(n) && n > 0 && n <= MAX_TOKEN_VALUE)
      ) {
        throw new Error('Invalid custom config in snapshot.');
      }
      const uniqueTokens = Array.from(new Set(tokenValues as number[]));
      if (uniqueTokens.length !== tokenValues.length || totalRounds > uniqueTokens.length) {
        throw new Error('Invalid custom config (duplicate tokens or rounds > tokens).');
      }
      config = { totalRounds, tokenValues: uniqueTokens };
    } else {
      throw new Error('Invalid config field in snapshot.');
    }

    if (!isSafeInt(readerIdx, -1)) {
      throw new Error('Invalid reader index in snapshot.');
    }
    if (!Array.isArray(playersRaw) || playersRaw.length > MAX_PLAYERS_PER_ROOM) {
      throw new Error('Invalid players list in snapshot.');
    }

    const unpackUsedTokens = (wire: unknown): number[] => {
      if (Array.isArray(wire)) {
        if (
          wire.length > config.tokenValues.length ||
          !wire.every((n) => isFiniteNum(n) && n > 0 && n <= MAX_TOKEN_VALUE)
        ) {
          throw new Error('Invalid usedTokens array.');
        }
        return wire as number[];
      }
      if (typeof wire !== 'number' || !Number.isSafeInteger(wire) || wire < 0 || config.tokenValues.length > 30) {
        throw new Error('Invalid usedTokens bitmask.');
      }
      const maxMask = (1 << config.tokenValues.length) - 1;
      if (wire > maxMask) throw new Error('Out-of-range usedTokens bitmask.');
      const out: number[] = [];
      for (let i = 0; i < config.tokenValues.length; i++) {
        if ((wire & (1 << i)) !== 0) out.push(config.tokenValues[i]!);
      }
      return out;
    };

    const seenPlayerIds = new Set<string>();
    const players = playersRaw.map((p) => {
      if (!Array.isArray(p) || p.length !== 6) throw new Error('Invalid snapshot player tuple.');
      const [id, name, color, deviceId, usedWire, score] = p;
      if (
        !isSafeId(id) ||
        seenPlayerIds.has(id) ||
        typeof name !== 'string' ||
        name.length > MAX_NAME_LENGTH ||
        typeof color !== 'string' ||
        !HEX_COLOR_PATTERN.test(color) ||
        !isSafeId(deviceId) ||
        !isFiniteNum(score)
      ) {
        throw new Error('Invalid snapshot player values.');
      }
      seenPlayerIds.add(id);
      return {
        id,
        name,
        color,
        deviceId,
        usedTokens: unpackUsedTokens(usedWire),
        score,
      };
    });

    if (readerIdx !== -1 && (typeof readerIdx !== 'number' || readerIdx < 0 || readerIdx >= players.length)) {
      throw new Error('Out-of-range reader index in snapshot.');
    }

    const idxToId = (idx: unknown): string => {
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= players.length) {
        return '';
      }
      return players[idx]!.id;
    };

    if (!Array.isArray(lockedIdxs)) throw new Error('Invalid lockedPlayerIds in snapshot.');

    let numberLine: HostSnapshot['numberLine'] = null;
    if (nlMarkersRaw !== null) {
      if (!Array.isArray(nlMarkersRaw)) throw new Error('Invalid numberLine in snapshot.');
      let prevValue = -Infinity;
      const rawMarkers = nlMarkersRaw.map((m) => {
        if (!Array.isArray(m) || m.length !== 2) throw new Error('Invalid marker tuple.');
        const [value, pIdxs] = m;
        if (!isFiniteNum(value) || !Array.isArray(pIdxs)) throw new Error('Invalid marker values.');
        if (value <= prevValue) throw new Error('Number line markers must be strictly ascending.');
        prevValue = value;
        return {
          value,
          display: formatNumberCompact(value),
          playerIds: pIdxs.map(idxToId).filter(Boolean),
        };
      });
      const markers = disambiguateMarkerDisplays(rawMarkers);
      numberLine = { markers, slots: buildSlotsFromMarkers(markers) };
    }

    let reveal: HostSnapshot['reveal'] = null;
    if (revRaw !== null) {
      if (!Array.isArray(revRaw) || revRaw.length !== 3) throw new Error('Invalid reveal tuple.');
      const [correctAnswer, correctNumber, outcomesRaw] = revRaw;
      if (typeof correctAnswer !== 'string' || correctAnswer.length > 64) {
        throw new Error('Invalid correctAnswer in reveal.');
      }
      if (correctNumber !== null && !isFiniteNum(correctNumber)) {
        throw new Error('Invalid correctNumber in reveal.');
      }
      if (!Array.isArray(outcomesRaw)) throw new Error('Invalid outcomes in reveal.');
      const outcomes: NonNullable<HostSnapshot['reveal']>['outcomes'] = {};
      for (const row of outcomesRaw) {
        if (!Array.isArray(row) || row.length !== 4) throw new Error('Invalid outcome tuple.');
        const [pIdx, choice, token, flags] = row;
        const pid = idxToId(pIdx);
        if (!pid) throw new Error('Out-of-range player index in reveal outcomes.');
        if (
          typeof choice !== 'string' ||
          choice.length > 16 ||
          !isFiniteNum(token) ||
          token <= 0 ||
          token > MAX_TOKEN_VALUE ||
          !isSafeInt(flags, 0) ||
          flags > 3
        ) {
          throw new Error('Invalid outcome values.');
        }
        outcomes[pid] = {
          choice,
          token,
          correct: (flags & 1) !== 0,
          overridden: (flags & 2) !== 0,
        };
      }
      reveal = {
        correctAnswer,
        correctNumber: correctNumber === null ? undefined : correctNumber,
        outcomes,
      };
    }

    let gameNumber: number | undefined;
    if (gameNumRaw !== undefined) {
      if (!isSafeInt(gameNumRaw, 1)) throw new Error('Invalid gameNumber in snapshot.');
      if (gameNumRaw > 1) gameNumber = gameNumRaw;
    }

    let tableWins: Record<string, number> | undefined;
    if (tableWinsRaw !== undefined && tableWinsRaw !== null) {
      if (!Array.isArray(tableWinsRaw) || tableWinsRaw.length !== players.length) {
        throw new Error('Invalid tableWins in snapshot.');
      }
      const winsMap: Record<string, number> = {};
      for (let i = 0; i < players.length; i++) {
        const w = tableWinsRaw[i];
        if (!isSafeInt(w, 0)) throw new Error('Invalid tableWins count in snapshot.');
        if (w > 0) winsMap[players[i]!.id] = w;
      }
      if (Object.keys(winsMap).length > 0) tableWins = winsMap;
    }

    const lockedPlayerIds = lockedIdxs.map(idxToId).filter(Boolean);
    let lockedChoices: Record<string, string> | undefined;
    if (lockedChoicesRaw !== undefined && lockedChoicesRaw !== null) {
      if (!Array.isArray(lockedChoicesRaw) || lockedChoicesRaw.length !== lockedPlayerIds.length) {
        throw new Error('Invalid lockedChoices in snapshot.');
      }
      const choiceMap: Record<string, string> = {};
      for (let i = 0; i < lockedPlayerIds.length; i++) {
        const c = lockedChoicesRaw[i];
        if (typeof c !== 'string' || c.length > 16) {
          throw new Error('Invalid choice string in lockedChoices.');
        }
        if (c) choiceMap[lockedPlayerIds[i]!] = c;
      }
      if (Object.keys(choiceMap).length > 0) lockedChoices = choiceMap;
    }

    return {
      v: 1,
      roomId,
      rev,
      ...(gameNumber !== undefined ? { gameNumber } : {}),
      ...(tableWins !== undefined ? { tableWins } : {}),
      round,
      phase,
      mode,
      config,
      readerPlayerId: readerIdx === -1 ? null : idxToId(readerIdx) || null,
      players,
      lockedPlayerIds,
      ...(lockedChoices !== undefined ? { lockedChoices } : {}),
      numberLine,
      reveal,
    };
  }

  throw new Error(`Unknown QR payload kind: ${String(kind)}`);
}

export function encodeRpcQr(msg: ClientRpc | HostSnapshot, saltOverride?: Uint8Array): string {
  const json = JSON.stringify(packMessage(msg));
  const payload = encodeUtf8(json);
  const salt = saltOverride && saltOverride.length === 4 ? saltOverride : randomSaltBytes();
  const masked = xorWithSalt(payload, salt);
  const combined = new Uint8Array(salt.length + masked.length);
  combined.set(salt, 0);
  combined.set(masked, salt.length);
  return `${RPC_QR_PREFIX}${bytesToBase64Url(combined)}`;
}

/**
 * Packs a Player JOIN_DEVICE RPC (E1:...) and WebRTC Answer SDP (W1:...) into a single
 * scannable Return QR so the Host registers the player immediately while upgrading to Live Wi-Fi.
 */
export function encodeCombinedReturnQr(
  joinRpc: Extract<ClientRpc, { type: 'JOIN_DEVICE' }>,
  answerToken: string,
): string {
  if (!joinRpc || joinRpc.type !== 'JOIN_DEVICE') {
    throw new Error('Combined Return QR requires a JOIN_DEVICE payload.');
  }
  const cleanAnswer = answerToken.trim();
  if (!/^W1:[A-Za-z0-9_-]+$/.test(cleanAnswer)) {
    throw new Error('Invalid WebRTC Answer token for combined Return QR.');
  }
  const joinToken = encodeRpcQr(joinRpc);
  const combined = `${COMBINED_QR_PREFIX}${joinToken}.${cleanAnswer}`;
  if (combined.length > MAX_COMBINED_QR_LENGTH) {
    throw new Error('Combined Return QR exceeds maximum size.');
  }
  return combined;
}

export function decodeCombinedReturnQr(
  raw: string,
): { joinRpc: Extract<ClientRpc, { type: 'JOIN_DEVICE' }>; answerToken: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(COMBINED_QR_PREFIX)) return null;
  if (trimmed.length > MAX_COMBINED_QR_LENGTH) {
    throw new Error('Combined Return QR exceeds maximum size.');
  }
  const body = trimmed.slice(COMBINED_QR_PREFIX.length);
  const parts = body.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Malformed combined Return QR.');
  }
  const [joinToken, answerToken] = parts;
  if (!/^E1:[A-Za-z0-9_-]+$/.test(joinToken) || !/^W1:[A-Za-z0-9_-]+$/.test(answerToken)) {
    throw new Error('Malformed combined Return QR segments.');
  }
  const decodedJoin = decodeRpcQr(joinToken);
  if (!isClientRpc(decodedJoin) || decodedJoin.type !== 'JOIN_DEVICE') {
    throw new Error('Combined Return QR is missing a valid player join payload.');
  }
  const answerDesc = decompressSdp(answerToken);
  if (answerDesc.type !== 'answer') {
    throw new Error('Combined Return QR is missing a valid WebRTC Answer.');
  }
  return { joinRpc: decodedJoin, answerToken };
}

export function decodeRpcQr(raw: string): ClientRpc | HostSnapshot {
  if (typeof raw !== 'string') {
    throw new Error('Not a Confidence Board RPC code.');
  }
  if (isOversizedQrLink(raw)) {
    throw new Error('RPC QR payload exceeds maximum size.');
  }
  const parsedLink = parseQrLinkOrToken(raw);
  if (parsedLink?.kind === 'offer') {
    throw new Error('That is a WebRTC pairing Offer QR, not a Sync or RPC code.');
  }
  const trimmed = parsedLink?.kind === 'rpc' ? parsedLink.token : raw.trim();
  if (!trimmed.startsWith(RPC_QR_PREFIX)) {
    throw new Error('Not a Confidence Board RPC code (expected E1: prefix).');
  }
  if (trimmed.length > MAX_RPC_QR_LENGTH) {
    throw new Error('RPC QR payload exceeds maximum size.');
  }
  const combined = base64UrlToBytes(trimmed.slice(RPC_QR_PREFIX.length), MAX_RPC_QR_LENGTH);
  if (combined.length < 5) {
    throw new Error('Corrupt RPC QR payload (too short).');
  }
  const salt = combined.slice(0, 4);
  const masked = combined.slice(4);
  const plain = xorWithSalt(masked, salt);
  let parsed: unknown;
  try {
    const json = decodeUtf8Fatal(plain);
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Corrupt RPC QR payload (invalid UTF-8 or JSON).');
  }
  return unpackMessage(parsed);
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Canonical deep validator for HostSnapshot (used by WebRTC onmessage AND storage loader).
 */
export function isHostSnapshot(msg: unknown): msg is HostSnapshot {
  if (!isPlainObj(msg) || 'type' in msg) return false;
  if (msg['v'] !== 1) return false;
  if (typeof msg['roomId'] !== 'string' || !msg['roomId'] || msg['roomId'].length > 12) return false;
  if (!isSafeInt(msg['rev'], 1) || !isSafeInt(msg['round'], 0)) return false;
  if (msg['gameNumber'] !== undefined && !isSafeInt(msg['gameNumber'], 1)) return false;
  if (msg['tableWins'] !== undefined) {
    if (!isPlainObj(msg['tableWins'])) return false;
    const entries = Object.entries(msg['tableWins']);
    if (entries.length > MAX_PLAYERS_PER_ROOM * 4) return false;
    for (const [pid, w] of entries) {
      if (!isSafeId(pid) || !isSafeInt(w, 0)) return false;
    }
  }
  if (typeof msg['phase'] !== 'string' || !VALID_PHASE_SET.has(msg['phase'])) return false;
  if (msg['mode'] !== null && (typeof msg['mode'] !== 'string' || !VALID_MODE_SET.has(msg['mode']))) {
    return false;
  }

  const cfg = msg['config'];
  if (!isPlainObj(cfg)) return false;
  if (
    !isSafeInt(cfg['totalRounds'], 1) ||
    !Array.isArray(cfg['tokenValues']) ||
    cfg['tokenValues'].length === 0 ||
    cfg['tokenValues'].length > 60 ||
    !cfg['tokenValues'].every((n) => isFiniteNum(n) && n > 0 && n <= MAX_TOKEN_VALUE)
  ) {
    return false;
  }

  if (msg['readerPlayerId'] !== null && !isSafeId(msg['readerPlayerId'])) return false;

  const players = msg['players'];
  if (!Array.isArray(players) || players.length > MAX_PLAYERS_PER_ROOM) return false;
  const seenPids = new Set<string>();
  for (const p of players) {
    if (!isPlainObj(p)) return false;
    if (
      !isSafeId(p['id']) ||
      seenPids.has(p['id']) ||
      typeof p['name'] !== 'string' ||
      p['name'].length > MAX_NAME_LENGTH ||
      typeof p['color'] !== 'string' ||
      !HEX_COLOR_PATTERN.test(p['color']) ||
      !isSafeId(p['deviceId']) ||
      !Array.isArray(p['usedTokens']) ||
      !p['usedTokens'].every((n) => isFiniteNum(n) && n > 0 && n <= MAX_TOKEN_VALUE) ||
      !isFiniteNum(p['score'])
    ) {
      return false;
    }
    seenPids.add(p['id']);
  }

  const locked = msg['lockedPlayerIds'];
  if (!Array.isArray(locked) || !locked.every((id) => isSafeId(id))) return false;
  if (msg['lockedChoices'] !== undefined) {
    if (msg['phase'] !== 'bet' || !isPlainObj(msg['lockedChoices'])) return false;
    const lockedSet = new Set(locked);
    const entries = Object.entries(msg['lockedChoices']);
    if (entries.length > MAX_PLAYERS_PER_ROOM) return false;
    for (const [pid, c] of entries) {
      if (
        !isSafeId(pid) ||
        !lockedSet.has(pid) ||
        typeof c !== 'string' ||
        c.length === 0 ||
        c.length > 16
      ) {
        return false;
      }
    }
  }

  const nl = msg['numberLine'];
  if (nl !== null) {
    if (
      !isPlainObj(nl) ||
      !Array.isArray(nl['markers']) ||
      !Array.isArray(nl['slots']) ||
      nl['markers'].length > MAX_PLAYERS_PER_ROOM ||
      nl['slots'].length > MAX_PLAYERS_PER_ROOM + 1
    ) {
      return false;
    }
    let prevVal = -Infinity;
    for (const m of nl['markers']) {
      if (
        !isPlainObj(m) ||
        !isFiniteNum(m['value']) ||
        m['value'] <= prevVal ||
        typeof m['display'] !== 'string' ||
        m['display'].length > 64 ||
        !Array.isArray(m['playerIds']) ||
        !m['playerIds'].every((id) => isSafeId(id))
      ) {
        return false;
      }
      prevVal = m['value'];
    }
    for (const s of nl['slots']) {
      if (
        !isPlainObj(s) ||
        typeof s['id'] !== 'string' ||
        s['id'].length > 16 ||
        typeof s['label'] !== 'string' ||
        s['label'].length > 128 ||
        (s['min'] !== null && !isFiniteNum(s['min'])) ||
        (s['max'] !== null && !isFiniteNum(s['max']))
      ) {
        return false;
      }
    }
  }

  const rev = msg['reveal'];
  if (rev !== null) {
    if (
      !isPlainObj(rev) ||
      typeof rev['correctAnswer'] !== 'string' ||
      rev['correctAnswer'].length > 64 ||
      !isPlainObj(rev['outcomes'])
    ) {
      return false;
    }
    if (rev['correctNumber'] !== undefined && !isFiniteNum(rev['correctNumber'])) return false;
    for (const [pid, o] of Object.entries(rev['outcomes'])) {
      if (!isSafeId(pid) || !hasOwn(rev['outcomes'], pid) || !isPlainObj(o)) return false;
      if (
        typeof o['choice'] !== 'string' ||
        o['choice'].length > 16 ||
        !isFiniteNum(o['token']) ||
        o['token'] <= 0 ||
        o['token'] > MAX_TOKEN_VALUE ||
        typeof o['correct'] !== 'boolean' ||
        typeof o['overridden'] !== 'boolean'
      ) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Canonical deep validator for ClientRpc (used by WebRTC onmessage).
 */
export function isClientRpc(msg: unknown): msg is ClientRpc {
  if (!isPlainObj(msg) || msg['v'] !== 1) return false;
  if (typeof msg['roomId'] !== 'string' || !msg['roomId'] || msg['roomId'].length > 12) return false;
  if (!isSafeId(msg['deviceId']) || !isSafeInt(msg['seq'], 1)) return false;
  if (msg['authToken'] !== undefined && (typeof msg['authToken'] !== 'string' || msg['authToken'].length > 64)) {
    return false;
  }

  const type = msg['type'];
  if (type === 'JOIN_DEVICE') {
    if (msg['transport'] !== 'webrtc' && msg['transport'] !== 'qr') return false;
    if (typeof msg['label'] !== 'string' || msg['label'].length > 64) return false;
    if (msg['profileUpdate'] !== undefined && typeof msg['profileUpdate'] !== 'boolean') {
      return false;
    }
    const players = msg['players'];
    if (!Array.isArray(players) || players.length === 0 || players.length > MAX_SEATS_PER_DEVICE) {
      return false;
    }
    return players.every(
      (p) =>
        isPlainObj(p) &&
        typeof p['name'] === 'string' &&
        p['name'].length <= MAX_NAME_LENGTH &&
        typeof p['color'] === 'string' &&
        HEX_COLOR_PATTERN.test(p['color']) &&
        (p['id'] === undefined || isSafeId(p['id'])),
    );
  }

  if (type === 'UPDATE_PROFILE') {
    const players = msg['players'];
    if (!Array.isArray(players) || players.length === 0 || players.length > MAX_SEATS_PER_DEVICE) {
      return false;
    }
    return players.every(
      (p) =>
        isPlainObj(p) &&
        isSafeId(p['id']) &&
        typeof p['name'] === 'string' &&
        p['name'].trim().length > 0 &&
        p['name'].length <= MAX_NAME_LENGTH &&
        typeof p['color'] === 'string' &&
        HEX_COLOR_PATTERN.test(p['color']),
    );
  }

  if (type === 'SUBMIT_ESTIMATES') {
    if (msg['gameNumber'] !== undefined && !isSafeInt(msg['gameNumber'], 1)) return false;
    if (!isSafeInt(msg['round'], 1)) return false;
    const entries = msg['entries'];
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_SEATS_PER_DEVICE) {
      return false;
    }
    return entries.every(
      (e) =>
        isPlainObj(e) &&
        isSafeId(e['playerId']) &&
        isFiniteNum(e['value']) &&
        typeof e['display'] === 'string' &&
        e['display'].length <= 32,
    );
  }

  if (type === 'SUBMIT_BETS') {
    if (msg['gameNumber'] !== undefined && !isSafeInt(msg['gameNumber'], 1)) return false;
    if (!isSafeInt(msg['round'], 1)) return false;
    const entries = msg['entries'];
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_SEATS_PER_DEVICE) {
      return false;
    }
    return entries.every(
      (e) =>
        isPlainObj(e) &&
        isSafeId(e['playerId']) &&
        typeof e['choice'] === 'string' &&
        e['choice'].length > 0 &&
        e['choice'].length <= 16 &&
        isFiniteNum(e['token']) &&
        e['token'] > 0 &&
        e['token'] <= MAX_TOKEN_VALUE,
    );
  }

  return false;
}
