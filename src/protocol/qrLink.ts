export type ParsedQrLink =
  | { kind: 'offer'; token: string; roomId?: string }
  | { kind: 'rpc'; token: string };

export const ROOM_CODE_RE = /^[A-Z0-9]{1,12}$/;
const TOKEN_SAFE_RE = /^(?:W1|E1):[A-Za-z0-9_-]+$/;
const MAX_QR_LINK_LENGTH = 20480;

/**
 * Returns `${origin}${pathname}` for HTTP(S) locations, or null otherwise
 * (so Node tests and non-HTTP origins never emit invalid `null#...` URLs).
 */
export function getAppBaseUrl(
  loc: { origin: string; pathname: string } | null =
    typeof window !== 'undefined' ? window.location : null,
): string | null {
  if (!loc || typeof loc.origin !== 'string' || typeof loc.pathname !== 'string') {
    return null;
  }
  if (!/^https?:\/\//i.test(loc.origin)) {
    return null;
  }
  return normalizeHttpBaseUrl(`${loc.origin}${loc.pathname}`);
}

/**
 * Normalizes an HTTP(S) base URL by stripping query/hash components.
 * Returns null for invalid or non-HTTP(S) URLs.
 */
export function normalizeHttpBaseUrl(baseUrl?: string | null): string | null {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return null;
  try {
    const url = new URL(baseUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Wraps a Host WebRTC Offer QR payload in an app URL fragment:
 *   `<baseUrl>#r=<ROOM>&w=W1:...`
 * Falls back to raw `W1:...` when baseUrl or roomId is unavailable.
 * Keeps `:` unencoded per RFC 3986 fragment pchar to minimize QR density.
 */
export function buildOfferQrLink(
  roomId: string,
  offerToken: string,
  baseUrl?: string | null,
): string {
  const token = offerToken.trim();
  if (!token.startsWith('W1:') || !TOKEN_SAFE_RE.test(token)) return token;
  const room = roomId.trim().toUpperCase();
  const cleanBase = normalizeHttpBaseUrl(baseUrl);
  if (!cleanBase || !ROOM_CODE_RE.test(room)) return token;
  return `${cleanBase}#r=${room}&w=${token}`;
}

/**
 * Wraps a Host Lobby/Sync QR payload in an app URL fragment:
 *   `<baseUrl>#e=E1:...`
 * Falls back to raw `E1:...` when baseUrl is unavailable.
 */
export function buildSyncQrLink(syncToken: string, baseUrl?: string | null): string {
  const token = syncToken.trim();
  if (!token.startsWith('E1:') || !TOKEN_SAFE_RE.test(token)) return token;
  const cleanBase = normalizeHttpBaseUrl(baseUrl);
  if (!cleanBase) return token;
  return `${cleanBase}#e=${token}`;
}

function parseFragmentParams(paramStr: string): ParsedQrLink | null {
  if (!paramStr) return null;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(paramStr);
  } catch {
    return null;
  }

  // Reject ambiguous duplicate parameters or co-occurring offer+rpc tokens
  const rAll = params.getAll('r');
  const wAll = params.getAll('w');
  const eAll = params.getAll('e');
  if (rAll.length > 1 || wAll.length > 1 || eAll.length > 1) return null;
  if (wAll.length > 0 && eAll.length > 0) return null;

  const w = wAll[0]?.trim();
  if (w && w.startsWith('W1:')) {
    const r = rAll[0]?.trim().toUpperCase();
    const roomId = r && ROOM_CODE_RE.test(r) ? r : undefined;
    return roomId ? { kind: 'offer', token: w, roomId } : { kind: 'offer', token: w };
  }

  const e = eAll[0]?.trim();
  if (e && e.startsWith('E1:')) {
    return { kind: 'rpc', token: e };
  }

  return null;
}

/**
 * Extracts either a WebRTC Offer (`W1:...` + optional `roomId`) or RPC/Sync (`E1:...`)
 * token from a raw code, a `#fragment`, or a full HTTP(S) deep-link URL (`#` fragment only;
 * query strings `?` are intentionally ignored so payloads never hit server logs/referrers).
 * Never throws on arbitrary input.
 */
export function parseQrLinkOrToken(raw: string): ParsedQrLink | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_QR_LINK_LENGTH) return null;

  if (trimmed.startsWith('W1:')) {
    return { kind: 'offer', token: trimmed };
  }
  if (trimmed.startsWith('E1:')) {
    return { kind: 'rpc', token: trimmed };
  }
  if (trimmed.startsWith('#')) {
    return parseFragmentParams(trimmed.slice(1));
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return parseFragmentParams(url.hash.slice(1));
  } catch {
    return null;
  }
}

export function extractOfferPayload(raw: string): { token: string; roomId?: string } | null {
  const parsed = parseQrLinkOrToken(raw);
  if (!parsed || parsed.kind !== 'offer') return null;
  return parsed.roomId ? { token: parsed.token, roomId: parsed.roomId } : { token: parsed.token };
}

export function extractRpcToken(raw: string): string | null {
  const parsed = parseQrLinkOrToken(raw);
  if (!parsed || parsed.kind !== 'rpc') return null;
  return parsed.token;
}

export function isDeepLinkUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  return parseQrLinkOrToken(trimmed) !== null;
}

export function isOversizedQrLink(raw: string): boolean {
  return typeof raw === 'string' && raw.trim().length > MAX_QR_LINK_LENGTH;
}
