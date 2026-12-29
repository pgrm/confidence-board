import { formatNumberCompact } from '../engine/numberParser';
import {
  DEFAULT_TOKEN_VALUES,
  type ClientRpc,
  type HostSnapshot,
  type Phase,
  type RemoteTransportKind,
  type RoundMode,
} from '../engine/types';

export const RPC_QR_PREFIX = 'E1:';
export const SDP_QR_PREFIX = 'W1:';

// ---------------------------------------------------------------------------
// Deterministic xorshift32 PRNG & Base64url helpers (browser + Node safe)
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
  }
  // Mix low 16 bits of timestamp so consecutive identical calls stay distinct
  const t = Date.now() & 0xffff;
  salt[2] = (salt[2]! ^ (t & 0xff)) & 0xff;
  salt[3] = (salt[3]! ^ ((t >>> 8) & 0xff)) & 0xff;
  return salt;
}

function saltToSeed(salt: Uint8Array): number {
  return (
    ((salt[0]! << 24) | (salt[1]! << 16) | (salt[2]! << 8) | salt[3]!) >>> 0
  );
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

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 = btoa(binary);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Compact Wire Schema for E1: Salted Anti-Peek QR Codes
// ---------------------------------------------------------------------------

const PHASE_TO_SHORT: Record<Phase, string> = {
  lobby: 'l',
  mode_select: 'm',
  estimate: 'e',
  estimate_reveal: 'er',
  bet: 'b',
  reveal: 'r',
  finished: 'f',
};
const SHORT_TO_PHASE: Record<string, Phase> = Object.fromEntries(
  Object.entries(PHASE_TO_SHORT).map(([k, v]) => [v, k as Phase]),
);

const MODE_TO_SHORT: Record<RoundMode, string> = {
  true_false: 'tf',
  more_or_less: 'ml',
  multiple_choice: 'mc',
  number_line: 'nl',
};
const SHORT_TO_MODE: Record<string, RoundMode> = Object.fromEntries(
  Object.entries(MODE_TO_SHORT).map(([k, v]) => [v, k as RoundMode]),
);

function packMessage(msg: ClientRpc | HostSnapshot): unknown {
  if ('type' in msg) {
    if (msg.type === 'JOIN_DEVICE') {
      return [
        'j',
        msg.roomId,
        msg.deviceId,
        msg.seq,
        msg.transport === 'webrtc' ? 'w' : 'q',
        msg.label,
        msg.players.map((p) => (p.id ? [p.name, p.color, p.id] : [p.name, p.color])),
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
      ];
    }
    return [
      'b',
      msg.roomId,
      msg.deviceId,
      msg.round,
      msg.seq,
      msg.entries.map((x) => [x.playerId, x.choice, x.token]),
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

  return [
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
}

function unpackMessage(raw: unknown): ClientRpc | HostSnapshot {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Malformed QR RPC payload.');
  }
  const kind = raw[0];

  if (kind === 'j') {
    const [, roomId, deviceId, seq, t, label, players] = raw as [
      string,
      string,
      string,
      number,
      string,
      string,
      Array<[string, string] | [string, string, string]>,
    ];
    const transport: RemoteTransportKind = t === 'w' ? 'webrtc' : 'qr';
    return {
      v: 1,
      roomId,
      deviceId,
      seq,
      type: 'JOIN_DEVICE',
      transport,
      label,
      players: players.map((p) =>
        p[2] ? { name: p[0], color: p[1], id: p[2] } : { name: p[0], color: p[1] },
      ),
    };
  }

  if (kind === 'e') {
    const [, roomId, deviceId, round, seq, entries] = raw as [
      string,
      string,
      string,
      number,
      number,
      Array<[string, number, string]>,
    ];
    return {
      v: 1,
      roomId,
      deviceId,
      round,
      seq,
      type: 'SUBMIT_ESTIMATES',
      entries: entries.map(([playerId, value, display]) => ({ playerId, value, display })),
    };
  }

  if (kind === 'b') {
    const [, roomId, deviceId, round, seq, entries] = raw as [
      string,
      string,
      string,
      number,
      number,
      Array<[string, string, number]>,
    ];
    return {
      v: 1,
      roomId,
      deviceId,
      round,
      seq,
      type: 'SUBMIT_BETS',
      entries: entries.map(([playerId, choice, token]) => ({ playerId, choice, token })),
    };
  }

  if (kind === 's') {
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
    ] = raw as [
      string,
      string,
      number,
      number,
      string,
      string | null,
      number | [number, number[]],
      number,
      Array<[string, string, string, string, number | number[], number]>,
      number[],
      Array<[number, number[]]> | null,
      [string, number | null, Array<[number, string, number, number]>] | null,
    ];

    const phase = SHORT_TO_PHASE[phaseShort];
    if (!phase) throw new Error('Invalid phase in snapshot QR.');
    const mode = modeShort ? SHORT_TO_MODE[modeShort] ?? null : null;

    const config =
      typeof cfgWire === 'number'
        ? {
            totalRounds: cfgWire === 0 ? 10 : cfgWire,
            tokenValues: [...DEFAULT_TOKEN_VALUES],
          }
        : { totalRounds: cfgWire[0], tokenValues: cfgWire[1] };

    const unpackUsedTokens = (wire: number | number[]): number[] => {
      if (Array.isArray(wire)) return wire;
      const out: number[] = [];
      for (let i = 0; i < config.tokenValues.length; i++) {
        if ((wire & (1 << i)) !== 0) out.push(config.tokenValues[i]!);
      }
      return out;
    };

    const players = playersRaw.map(([id, name, color, deviceId, usedWire, score]) => ({
      id,
      name,
      color,
      deviceId,
      usedTokens: unpackUsedTokens(usedWire),
      score,
    }));

    const idxToId = (idx: number) => players[idx]?.id ?? '';

    const numberLine = nlMarkersRaw
      ? (() => {
          const markers = nlMarkersRaw.map(([value, pIdxs]) => ({
            value,
            display: formatNumberCompact(value),
            playerIds: pIdxs.map(idxToId).filter(Boolean),
          }));
          const slots =
            markers.length === 0
              ? []
              : [
                  {
                    id: 'S0',
                    label: `< ${markers[0]!.display}`,
                    min: null,
                    max: markers[0]!.value,
                  },
                  ...markers.slice(1).map((curr, i) => {
                    const prev = markers[i]!;
                    return {
                      id: `S${i + 1}`,
                      label: `${prev.display} – ${curr.display}`,
                      min: prev.value,
                      max: curr.value,
                    };
                  }),
                  {
                    id: `S${markers.length}`,
                    label: `> ${markers[markers.length - 1]!.display}`,
                    min: markers[markers.length - 1]!.value,
                    max: null,
                  },
                ];
          return { markers, slots };
        })()
      : null;

    return {
      v: 1,
      roomId,
      rev,
      round,
      phase,
      mode,
      config,
      readerPlayerId: readerIdx >= 0 ? idxToId(readerIdx) || null : null,
      players,
      lockedPlayerIds: lockedIdxs.map(idxToId).filter(Boolean),
      numberLine,
      reveal: revRaw
        ? {
            correctAnswer: revRaw[0],
            correctNumber: revRaw[1] ?? undefined,
            outcomes: Object.fromEntries(
              revRaw[2]
                .map(([pIdx, choice, token, flags]) => {
                  const pid = idxToId(pIdx);
                  if (!pid) return null;
                  return [
                    pid,
                    {
                      choice,
                      token,
                      correct: (flags & 1) !== 0,
                      overridden: (flags & 2) !== 0,
                    },
                  ] as const;
                })
                .filter((x): x is NonNullable<typeof x> => x !== null),
            ),
          }
        : null,
    };
  }

  throw new Error(`Unknown QR payload kind: ${String(kind)}`);
}

export function encodeRpcQr(msg: ClientRpc | HostSnapshot): string {
  const json = JSON.stringify(packMessage(msg));
  const payload = utf8Encoder.encode(json);
  const salt = randomSaltBytes();
  const masked = xorWithSalt(payload, salt);
  const combined = new Uint8Array(salt.length + masked.length);
  combined.set(salt, 0);
  combined.set(masked, salt.length);
  return `${RPC_QR_PREFIX}${bytesToBase64Url(combined)}`;
}

export function decodeRpcQr(raw: string): ClientRpc | HostSnapshot {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(RPC_QR_PREFIX)) {
    throw new Error('Not a Confidence Board RPC code (expected E1: prefix).');
  }
  const combined = base64UrlToBytes(trimmed.slice(RPC_QR_PREFIX.length));
  if (combined.length < 5) {
    throw new Error('Corrupt RPC QR payload (too short).');
  }
  const salt = combined.slice(0, 4);
  const masked = combined.slice(4);
  const plain = xorWithSalt(masked, salt);
  const json = utf8Decoder.decode(plain);
  return unpackMessage(JSON.parse(json));
}

export function isHostSnapshot(msg: ClientRpc | HostSnapshot): msg is HostSnapshot {
  return !('type' in msg);
}

export function isClientRpc(msg: ClientRpc | HostSnapshot): msg is ClientRpc {
  return 'type' in msg;
}

// ---------------------------------------------------------------------------
// Minimal SDP Compressor for W1: Offline WebRTC QR Handshake
// ---------------------------------------------------------------------------

interface CompactSdp {
  /** 'o' = offer, 'a' = answer */
  t: 'o' | 'a';
  /** ice-ufrag */
  u: string;
  /** ice-pwd */
  p: string;
  /** SHA-256 DTLS fingerprint */
  f: string;
  /** setup attribute ('actpass' | 'active' | 'passive') */
  s: string;
  /** compact host/mDNS candidates (without leading 'a=candidate:') */
  c: string[];
}

export function compressSdp(desc: RTCSessionDescriptionInit): string {
  const sdp = desc.sdp ?? '';
  const type = desc.type === 'answer' ? 'a' : 'o';

  const ufrag = sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1]?.trim() ?? '';
  const pwd = sdp.match(/^a=ice-pwd:(.+)$/m)?.[1]?.trim() ?? '';
  const fp = sdp.match(/^a=fingerprint:sha-256 (.+)$/m)?.[1]?.trim() ?? '';
  const setup = sdp.match(/^a=setup:(.+)$/m)?.[1]?.trim() ?? (type === 'o' ? 'actpass' : 'active');

  if (!ufrag || !pwd || !fp) {
    throw new Error('Incomplete WebRTC SDP (missing ICE or DTLS fingerprint).');
  }

  // Keep host UDP candidates (including mDNS .local host candidates), deduplicated
  const seen = new Set<string>();
  const cands: string[] = [];
  for (const line of sdp.split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const body = line.slice('a=candidate:'.length).trim();
    if (!body.includes(' typ host')) continue;
    // Strip optional trailing generation/ufrag/network metadata to shrink QR size
    const stripped = body.replace(/\s+(generation|ufrag|network-id|network-cost)\s+\S+/g, '');
    if (!seen.has(stripped)) {
      seen.add(stripped);
      cands.push(stripped);
    }
  }

  // Cap at 4 candidates so QR stays compact and fast to scan
  const compact: CompactSdp = {
    t: type,
    u: ufrag,
    p: pwd,
    f: fp,
    s: setup,
    c: cands.slice(0, 4),
  };
  const bytes = utf8Encoder.encode(JSON.stringify(compact));
  return `${SDP_QR_PREFIX}${bytesToBase64Url(bytes)}`;
}

export function decompressSdp(encoded: string): RTCSessionDescriptionInit {
  const trimmed = encoded.trim();
  if (!trimmed.startsWith(SDP_QR_PREFIX)) {
    throw new Error('Not a WebRTC pairing QR code (expected W1: prefix).');
  }
  const compact = JSON.parse(
    utf8Decoder.decode(base64UrlToBytes(trimmed.slice(SDP_QR_PREFIX.length))),
  ) as CompactSdp;

  if (!compact.u || !compact.p || !compact.f) {
    throw new Error('Invalid pairing QR payload.');
  }

  const lines = [
    'v=0',
    'o=- 0 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${compact.u}`,
    `a=ice-pwd:${compact.p}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${compact.f}`,
    `a=setup:${compact.s}`,
    'a=mid:0',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    ...compact.c.map((c) => `a=candidate:${c}`),
    'a=end-of-candidates',
  ];

  return {
    type: compact.t === 'a' ? 'answer' : 'offer',
    sdp: lines.join('\r\n') + '\r\n',
  };
}
