import { base64UrlToBytes, bytesToBase64Url, decodeUtf8Fatal, encodeUtf8 } from './base64url';
import type { CandidateStats } from './diagnostics';
import { isOversizedQrLink, parseQrLinkOrToken } from './qrLink';

export const SDP_QR_PREFIX = 'W1:';
const MAX_SDP_QR_LENGTH = 4096;
const MAX_CANDIDATES = 6;
const MAX_SCTP_MESSAGE_SIZE = 16777216;

const ICE_CHAR_RE = /^[a-zA-Z0-9+/]{1,256}$/;
const SHA256_FP_RE = /^(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/;
const SETUP_VALUES = new Set(['actpass', 'active', 'passive']);
const MID_RE = /^[a-zA-Z0-9_-]{1,16}$/;
const PORT_RE = /^\d{1,5}$/;
const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_RE = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);
const HAS_CTRL_RE = /[\r\n\0-\x1f\x7f]/;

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
  /** media id */
  m?: string;
  /** SCTP port */
  sp?: number;
  /** SCTP max-message-size */
  mm?: number;
  /** Offer ice-ufrag echoed in Answers to detect stale Join QR scans instantly */
  ou?: string;
  /** UDP host / mDNS candidates (without leading 'a=candidate:') */
  c: string[];
}

function expandIpv6(addr: string): number[] | null {
  const clean = addr.split('%')[0]!.toLowerCase();
  if (!clean.includes(':')) return null;

  // Handle IPv4-mapped tail like ::ffff:127.0.0.1
  let working = clean;
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!IPV4_RE.test(tail)) return null;
    const octets = tail.split('.').map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fillCount = 8 - left.length - right.length;
  if (halves.length === 1 && fillCount !== 0) return null;
  if (halves.length === 2 && fillCount < 0) return null;

  const groups = [...left, ...Array<string>(Math.max(0, fillCount)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

function isLoopbackOrUnspecified(addr: string): boolean {
  const lower = addr.toLowerCase();
  if (lower.startsWith('127.') || lower === '0.0.0.0') return true;
  if (lower.includes(':')) {
    const groups = expandIpv6(lower);
    if (!groups) return true;
    const first7Zero = groups.slice(0, 7).every((g) => g === 0);
    // :: (unspecified) or ::1 (loopback), including expanded forms
    if (first7Zero && (groups[7] === 0 || groups[7] === 1)) return true;
    // ::ffff:127.0.0.0/104 (IPv4-mapped loopback)
    const first5Zero = groups.slice(0, 5).every((g) => g === 0);
    if (first5Zero && groups[5] === 0xffff && (groups[6]! >>> 8) === 127) return true;
  }
  return false;
}

function candidateScore(addr: string): number {
  const lower = addr.toLowerCase();
  // Skip loopback & unspecified (IPv4, expanded IPv6, IPv4-mapped IPv6)
  if (isLoopbackOrUnspecified(lower)) return 99;
  // Prefer private IPv4 LAN addresses first (most reliable on hotspots & home Wi-Fi)
  if (IPV4_RE.test(lower) && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(lower)) return 0;
  // Next prefer mDNS .local hostnames (modern Chrome/Safari privacy obfuscation)
  if (lower.endsWith('.local')) return 1;
  // Other non-link-local IPv4
  if (IPV4_RE.test(lower)) return 2;
  // Global IPv6
  if (!lower.startsWith('fe80:')) return 3;
  // Link-local IPv6 last
  return 4;
}

function isValidHostUdpCandidate(body: string): { valid: boolean; addr: string } {
  if (!body || body.length > 256 || HAS_CTRL_RE.test(body)) {
    return { valid: false, addr: '' };
  }
  const parts = body.trim().split(/\s+/);
  // RFC 8839: foundation component transport priority connection-address port typ cand-type
  if (parts.length < 8) return { valid: false, addr: '' };
  const foundation = parts[0] ?? '';
  const component = parts[1];
  const transport = parts[2]?.toLowerCase();
  const priority = parts[3] ?? '';
  const addr = parts[4] ?? '';
  const portRaw = parts[5] ?? '';
  const port = Number(portRaw);
  const typKeyword = parts[6]?.toLowerCase();
  const typValue = parts[7]?.toLowerCase();

  if (!/^[a-zA-Z0-9+/]{1,32}$/.test(foundation) || !/^\d+$/.test(priority)) {
    return { valid: false, addr: '' };
  }
  if (component !== '1' || transport !== 'udp' || typKeyword !== 'typ' || typValue !== 'host') {
    return { valid: false, addr: '' };
  }
  if (!PORT_RE.test(portRaw) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { valid: false, addr: '' };
  }
  if (!addr || !/^[a-zA-Z0-9.:%-]+$/.test(addr)) {
    return { valid: false, addr: '' };
  }
  return { valid: true, addr };
}

function randomSessionId(): string {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let val = 0n;
  for (const b of bytes) val = (val << 8n) | BigInt(b);
  return val.toString();
}

export function inspectSdpCandidates(sdp: string): CandidateStats {
  const stats: CandidateStats = {
    totalRaw: 0,
    keptUdpHost: 0,
    ipv4Lan: 0,
    mdnsLocal: 0,
    ipv4Other: 0,
    ipv6Global: 0,
    ipv6LinkLocal: 0,
    loopbackFiltered: 0,
    tcpFiltered: 0,
    srflxOrRelay: 0,
  };
  for (const line of sdp.split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    stats.totalRaw += 1;
    const body = line.slice('a=candidate:'.length).trim();
    const parts = body.split(/\s+/);
    const transport = parts[2]?.toLowerCase();
    const addr = parts[4] ?? '';
    const typValue = parts[7]?.toLowerCase();
    if (transport === 'tcp') {
      stats.tcpFiltered += 1;
      continue;
    }
    if (typValue === 'srflx' || typValue === 'relay' || typValue === 'prflx') {
      stats.srflxOrRelay += 1;
      continue;
    }
    const check = isValidHostUdpCandidate(body);
    if (!check.valid) continue;
    const score = candidateScore(addr);
    if (score >= 99) {
      stats.loopbackFiltered += 1;
      continue;
    }
    stats.keptUdpHost += 1;
    if (score === 0) stats.ipv4Lan += 1;
    else if (score === 1) stats.mdnsLocal += 1;
    else if (score === 2) stats.ipv4Other += 1;
    else if (score === 3) stats.ipv6Global += 1;
    else if (score === 4) stats.ipv6LinkLocal += 1;
  }
  return stats;
}

export function extractSdpUfrag(sdp: string): string | null {
  if (typeof sdp !== 'string') return null;
  const ufrag = sdp.match(/^a=ice-ufrag:([^\r\n]+)$/m)?.[1]?.trim() ?? '';
  return ICE_CHAR_RE.test(ufrag) ? ufrag : null;
}

export function extractAnswerOfferTag(encoded: string): string | null {
  if (typeof encoded !== 'string') return null;
  if (isOversizedQrLink(encoded)) return null;
  const trimmed = encoded.trim();
  if (!trimmed.startsWith(SDP_QR_PREFIX) || trimmed.length > MAX_SDP_QR_LENGTH) return null;
  try {
    const parsed: unknown = JSON.parse(
      decodeUtf8Fatal(base64UrlToBytes(trimmed.slice(SDP_QR_PREFIX.length), MAX_SDP_QR_LENGTH)),
    );
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const compact = parsed as Record<string, unknown>;
    if (compact['t'] !== 'a') return null;
    const ou = compact['ou'];
    return typeof ou === 'string' && ICE_CHAR_RE.test(ou) ? ou : null;
  } catch {
    return null;
  }
}

export function compressSdp(desc: RTCSessionDescriptionInit, offerUfrag?: string): string {
  const sdp = desc.sdp ?? '';
  const type = desc.type === 'answer' ? 'a' : 'o';

  const ufrag = sdp.match(/^a=ice-ufrag:([^\r\n]+)$/m)?.[1]?.trim() ?? '';
  const pwd = sdp.match(/^a=ice-pwd:([^\r\n]+)$/m)?.[1]?.trim() ?? '';
  const fp = sdp.match(/^a=fingerprint:sha-256 ([^\r\n]+)$/m)?.[1]?.trim() ?? '';
  const setup = sdp.match(/^a=setup:([^\r\n]+)$/m)?.[1]?.trim() ?? (type === 'o' ? 'actpass' : 'active');
  const mid = sdp.match(/^a=mid:([^\r\n]+)$/m)?.[1]?.trim();
  const sctpPortRaw = sdp.match(/^a=sctp-port:(\d+)$/m)?.[1];
  const maxMsgRaw = sdp.match(/^a=max-message-size:(\d+)$/m)?.[1];

  if (!ufrag || !pwd || !fp || !ICE_CHAR_RE.test(ufrag) || !ICE_CHAR_RE.test(pwd) || !SHA256_FP_RE.test(fp)) {
    throw new Error('Incomplete or invalid WebRTC SDP (missing ICE or SHA-256 fingerprint).');
  }
  if (!SETUP_VALUES.has(setup)) {
    throw new Error(`Unsupported WebRTC DTLS setup role: ${setup}`);
  }

  const seen = new Set<string>();
  const scored: Array<{ stripped: string; score: number }> = [];
  for (const line of sdp.split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const body = line.slice('a=candidate:'.length).trim();
    const check = isValidHostUdpCandidate(body);
    if (!check.valid) continue;
    const score = candidateScore(check.addr);
    if (score >= 99) continue; // skip loopback
    const stripped = body.replace(/\s+(generation|ufrag|network-id|network-cost)\s+\S+/g, '');
    if (!seen.has(stripped)) {
      seen.add(stripped);
      scored.push({ stripped, score });
    }
  }

  scored.sort((a, b) => a.score - b.score);
  const cands = scored.slice(0, MAX_CANDIDATES).map((x) => x.stripped);

  if (cands.length === 0) {
    throw new Error(
      'No local Wi-Fi UDP candidates found. Ensure Local Network permission is granted, or continue in Offline QR mode.',
    );
  }

  const compact: CompactSdp = {
    t: type,
    u: ufrag,
    p: pwd,
    f: fp,
    s: setup,
    c: cands,
  };
  if (mid && mid !== '0' && MID_RE.test(mid)) compact.m = mid;
  if (sctpPortRaw) {
    const sp = Number(sctpPortRaw);
    if (Number.isInteger(sp) && sp > 0 && sp <= 65535 && sp !== 5000) compact.sp = sp;
  }
  if (maxMsgRaw) {
    const mm = Number(maxMsgRaw);
    if (Number.isInteger(mm) && mm >= 16384 && mm !== 262144) {
      compact.mm = Math.min(mm, MAX_SCTP_MESSAGE_SIZE);
    }
  }
  if (type === 'a' && offerUfrag && ICE_CHAR_RE.test(offerUfrag)) {
    compact.ou = offerUfrag;
  }

  const bytes = encodeUtf8(JSON.stringify(compact));
  return `${SDP_QR_PREFIX}${bytesToBase64Url(bytes)}`;
}

export function decompressSdp(encoded: string): RTCSessionDescriptionInit {
  if (typeof encoded !== 'string') {
    throw new Error('Not a WebRTC pairing QR code.');
  }
  if (isOversizedQrLink(encoded)) {
    throw new Error('Pairing QR code exceeds maximum size.');
  }
  const parsedLink = parseQrLinkOrToken(encoded);
  if (parsedLink?.kind === 'rpc') {
    throw new Error('That is a Table Sync/RPC QR, not a WebRTC pairing QR.');
  }
  const trimmed = parsedLink?.kind === 'offer' ? parsedLink.token : encoded.trim();
  if (!trimmed.startsWith(SDP_QR_PREFIX)) {
    throw new Error('Not a WebRTC pairing QR code (expected W1: prefix).');
  }
  if (trimmed.length > MAX_SDP_QR_LENGTH) {
    throw new Error('Pairing QR code exceeds maximum size.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8Fatal(base64UrlToBytes(trimmed.slice(SDP_QR_PREFIX.length), MAX_SDP_QR_LENGTH)));
  } catch {
    throw new Error('Corrupt pairing QR payload.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid pairing QR structure.');
  }

  const compact = parsed as Record<string, unknown>;
  const t = compact['t'];
  const u = compact['u'];
  const p = compact['p'];
  const f = compact['f'];
  const s = compact['s'];
  const m = compact['m'];
  const sp = compact['sp'];
  const mm = compact['mm'];
  const ou = compact['ou'];
  const c = compact['c'];

  if (t !== 'o' && t !== 'a') {
    throw new Error('Invalid SDP type in pairing QR.');
  }
  if (ou !== undefined && (t !== 'a' || typeof ou !== 'string' || !ICE_CHAR_RE.test(ou))) {
    throw new Error('Invalid offer tag in pairing QR.');
  }
  if (typeof u !== 'string' || !ICE_CHAR_RE.test(u)) {
    throw new Error('Invalid ICE ufrag in pairing QR.');
  }
  if (typeof p !== 'string' || !ICE_CHAR_RE.test(p)) {
    throw new Error('Invalid ICE pwd in pairing QR.');
  }
  if (typeof f !== 'string' || !SHA256_FP_RE.test(f)) {
    throw new Error('Invalid DTLS fingerprint in pairing QR.');
  }
  if (typeof s !== 'string' || !SETUP_VALUES.has(s)) {
    throw new Error('Invalid DTLS setup role in pairing QR.');
  }
  const mid = m === undefined ? '0' : m;
  if (typeof mid !== 'string' || !MID_RE.test(mid)) {
    throw new Error('Invalid media id in pairing QR.');
  }
  const sctpPort = sp === undefined ? 5000 : sp;
  if (typeof sctpPort !== 'number' || !Number.isInteger(sctpPort) || sctpPort < 1 || sctpPort > 65535) {
    throw new Error('Invalid SCTP port in pairing QR.');
  }
  const maxMsgSize = mm === undefined ? 262144 : mm;
  if (typeof maxMsgSize !== 'number' || !Number.isInteger(maxMsgSize) || maxMsgSize < 16384 || maxMsgSize > MAX_SCTP_MESSAGE_SIZE) {
    throw new Error('Invalid SCTP max-message-size in pairing QR.');
  }
  if (!Array.isArray(c) || c.length === 0 || c.length > MAX_CANDIDATES) {
    throw new Error('Invalid ICE candidates list in pairing QR.');
  }
  for (const cand of c) {
    if (typeof cand !== 'string') {
      throw new Error('Malformed ICE candidate in pairing QR.');
    }
    const check = isValidHostUdpCandidate(cand);
    if (!check.valid || candidateScore(check.addr) >= 99) {
      throw new Error('Malformed or loopback ICE candidate in pairing QR.');
    }
  }

  const lines = [
    'v=0',
    `o=- ${randomSessionId()} 2 IN IP4 127.0.0.1`,
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mid}`,
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${u}`,
    `a=ice-pwd:${p}`,
    `a=fingerprint:sha-256 ${f}`,
    `a=setup:${s}`,
    `a=mid:${mid}`,
    `a=sctp-port:${sctpPort}`,
    `a=max-message-size:${maxMsgSize}`,
    ...(c as string[]).map((cand) => `a=candidate:${cand}`),
    'a=end-of-candidates',
  ];

  return {
    type: t === 'a' ? 'answer' : 'offer',
    sdp: lines.join('\r\n') + '\r\n',
  };
}
