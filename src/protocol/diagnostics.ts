export type DiagnosticLevel = 'info' | 'warn' | 'error';
export type DiagnosticArea = 'webrtc' | 'qr' | 'session' | 'app';

export interface CandidateStats {
  totalRaw: number;
  keptUdpHost: number;
  ipv4Lan: number;
  mdnsLocal: number;
  ipv4Other: number;
  ipv6Global: number;
  ipv6LinkLocal: number;
  loopbackFiltered: number;
  tcpFiltered: number;
  srflxOrRelay: number;
}

export type DiagnosisCode =
  | 'UNSUPPORTED_BROWSER'
  | 'NO_LOCAL_CANDIDATES'
  | 'MDNS_ONLY_BLOCKED'
  | 'LAN_BLOCKED_OR_ISOLATED'
  | 'OFFER_EXPIRED_OR_USED'
  | 'HANDSHAKE_OR_APP_BUG';

const VALID_DIAGNOSIS_CODES = new Set<string>([
  'UNSUPPORTED_BROWSER',
  'NO_LOCAL_CANDIDATES',
  'MDNS_ONLY_BLOCKED',
  'LAN_BLOCKED_OR_ISOLATED',
  'OFFER_EXPIRED_OR_USED',
  'HANDSHAKE_OR_APP_BUG',
]);
const VALID_LEVELS = new Set<string>(['info', 'warn', 'error']);
const VALID_AREAS = new Set<string>(['webrtc', 'qr', 'session', 'app']);

export interface ConnectionDiagnosis {
  code: DiagnosisCode;
  category: 'unsupported' | 'network' | 'bug';
  title: string;
  explanation: string;
  actionHint: string;
  ts: number;
  candidateStats?: CandidateStats;
  rawError?: string;
}

export interface DiagnosticEvent {
  ts: number;
  level: DiagnosticLevel;
  area: DiagnosticArea;
  event: string;
  detail?: Record<string, string | number | boolean | null>;
}

export interface DeviceCapabilities {
  webrtc: boolean;
  dataChannel: boolean;
  camera: boolean;
  barcodeDetector: boolean;
  wakeLock: boolean;
  serviceWorker: boolean;
  swControlled: boolean;
  secureContext: boolean;
  online: boolean;
  userAgent: string;
  viewport: string;
  origin: string;
  appVersion: string;
}

const DIAG_LOG_KEY = 'cb_diag_log_v1';
const DIAG_LATEST_KEY = 'cb_diag_latest_v1';
const MAX_DIAG_EVENTS = 200;
const MAX_GITHUB_URL_LENGTH = 2000;
const MAX_VALID_TS = 8.64e15;
const GITHUB_ISSUES_NEW_URL = 'https://github.com/pgrm/confidence-board/issues/new';

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV4_INLINE_RE = /\b(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}\b/g;
const UA_PRODUCT_PREFIX_RE =
  /(?:^|\s)(?:Chrome|Chromium|Edg|EdgA|EdgiOS|CriOS|FxiOS|Firefox|Safari|Version|OPR|SamsungBrowser)\/$/i;
const MDNS_INLINE_RE = /\b[a-z0-9-]+\.local\b/gi;
const IPV6_INLINE_RE =
  /(^|[^a-z0-9:])((?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?|::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?|(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4})(?=$|[^a-z0-9:])/gi;
const TOKEN_INLINE_RE =
  /\b(?:C1:E1:[A-Za-z0-9_-]+\.W1:[A-Za-z0-9_-]+|(?:C1|E1|W1):[A-Za-z0-9_.-]+)/g;

let eventsCache: DiagnosticEvent[] | null = null;
let latestDiagnosisCache: ConnectionDiagnosis | null | undefined;
const subscribers = new Set<() => void>();

/**
 * Strips host-identifying IP octets and mDNS UUIDs before logging or sharing reports.
 */
export function anonymizeHostAddress(addr: string): string {
  const lower = addr.trim().toLowerCase();
  if (!lower) return 'empty';
  if (lower.startsWith('127.') || lower === '0.0.0.0' || lower === '::1' || lower === '::') {
    return 'loopback';
  }
  if (lower.endsWith('.local')) return 'mdns:.local';
  if (IPV4_RE.test(lower)) {
    if (lower.startsWith('192.168.')) return '192.168.x.x';
    if (lower.startsWith('10.')) return '10.x.x.x';
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(lower)) return '172.x.x.x';
    return 'ipv4-other';
  }
  if (lower.includes(':')) {
    if (lower.startsWith('::ffff:127.')) return 'loopback';
    if (lower.startsWith('fe80:')) return 'ipv6-link-local';
    return 'ipv6-global';
  }
  return 'unknown';
}

/**
 * Scrubs raw IP addresses, .local mDNS names, and C1:/E1:/W1: payloads from free-form text.
 */
export function redactSensitiveText(input: string, maxLen = 240): string {
  const scrubbed = input
    .replace(TOKEN_INLINE_RE, '[token]')
    .replace(MDNS_INLINE_RE, 'mdns:.local')
    .replace(IPV4_INLINE_RE, (m, offset: number, full: string) => {
      // Preserve only known browser User-Agent version tokens like Chrome/134.0.0.0
      if (UA_PRODUCT_PREFIX_RE.test(full.slice(Math.max(0, offset - 20), offset))) {
        return m;
      }
      return anonymizeHostAddress(m);
    })
    .replace(IPV6_INLINE_RE, (_m, prefix: string, addr: string) => `${prefix}${anonymizeHostAddress(addr)}`)
    .replace(/```/g, "'''");
  return scrubbed.length > maxLen ? scrubbed.slice(0, maxLen) : scrubbed;
}

function summarizeOriginForReport(origin: string): string {
  try {
    const url = new URL(origin);
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') {
      return `${url.protocol}//loopback`;
    }
    if (url.hostname.startsWith('[') && url.hostname.endsWith(']')) {
      return `${url.protocol}//[${anonymizeHostAddress(url.hostname.slice(1, -1))}]`;
    }
    if (url.hostname.includes(':')) {
      return `${url.protocol}//[${anonymizeHostAddress(url.hostname)}]`;
    }
    if (IPV4_RE.test(url.hostname)) {
      return `${url.protocol}//${anonymizeHostAddress(url.hostname)}`;
    }
    if (url.hostname.endsWith('.local')) {
      return `${url.protocol}//mdns:.local`;
    }
    if (url.hostname.endsWith('.ts.net')) {
      return `${url.protocol}//[tailnet]`;
    }
    return `${url.protocol}//${url.hostname}`;
  } catch {
    return 'none';
  }
}

function isTestMode(): boolean {
  try {
    return (
      (typeof import.meta !== 'undefined' &&
        (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === 'test') ||
      false
    );
  } catch {
    return false;
  }
}

function readStorage(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, val: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
  } catch {
    // ignore quota / private mode errors
  }
}

function removeStorage(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function safeFormatTime(ts: number): string {
  if (!Number.isFinite(ts) || Math.abs(ts) > MAX_VALID_TS) return '--:--:--';
  return new Date(ts).toISOString().slice(11, 23);
}

function isValidDiagEvent(raw: unknown): raw is DiagnosticEvent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e['ts'] === 'number' &&
    Number.isFinite(e['ts']) &&
    Math.abs(e['ts']) <= MAX_VALID_TS &&
    typeof e['level'] === 'string' &&
    VALID_LEVELS.has(e['level']) &&
    typeof e['area'] === 'string' &&
    VALID_AREAS.has(e['area']) &&
    typeof e['event'] === 'string' &&
    e['event'].length <= 120
  );
}

function loadEvents(): DiagnosticEvent[] {
  if (eventsCache !== null) return eventsCache;
  const raw = readStorage(DIAG_LOG_KEY);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const clean = parsed.filter(isValidDiagEvent).slice(-MAX_DIAG_EVENTS);
        eventsCache = clean;
        if (clean.length !== parsed.length) {
          writeStorage(DIAG_LOG_KEY, JSON.stringify(clean));
        }
        return eventsCache;
      }
    } catch {
      // fall through to clear corrupt storage
    }
    removeStorage(DIAG_LOG_KEY);
  }
  eventsCache = [];
  return eventsCache;
}

function notifySubscribers(): void {
  for (const fn of subscribers) {
    try {
      fn();
    } catch {
      // ignore subscriber errors
    }
  }
}

const REDACT_KEY_PARTS = ['token', 'secret', 'sdp', 'pwd', 'auth', 'password', 'credential', 'ufrag', 'fingerprint', 'key'];
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeDetail(
  detail?: Record<string, unknown>,
): Record<string, string | number | boolean | null> | undefined {
  if (!detail) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const lk = k.toLowerCase();
    if (REDACT_KEY_PARTS.some((part) => lk.includes(part))) {
      out[k] = '[redacted]';
      continue;
    }
    if (v === null || typeof v === 'boolean' || typeof v === 'number') {
      out[k] = typeof v === 'number' && !Number.isFinite(v) ? null : (v as number | boolean | null);
    } else if (typeof v === 'string') {
      out[k] = redactSensitiveText(v, 180);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function logDiag(
  level: DiagnosticLevel,
  area: DiagnosticArea,
  event: string,
  detail?: Record<string, unknown>,
): void {
  const entry: DiagnosticEvent = {
    ts: Date.now(),
    level,
    area,
    event: event.slice(0, 120),
    ...(detail ? { detail: sanitizeDetail(detail) } : {}),
  };
  const list = loadEvents();
  list.push(entry);
  if (list.length > MAX_DIAG_EVENTS) {
    list.splice(0, list.length - MAX_DIAG_EVENTS);
  }
  writeStorage(DIAG_LOG_KEY, JSON.stringify(list));

  if (!isTestMode() && typeof console !== 'undefined') {
    const prefix = `[ConfidenceBoard:${area}] ${entry.event}`;
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
    if (entry.detail) fn(prefix, entry.detail);
    else fn(prefix);
  }
  notifySubscribers();
}

export function classifyConnectionFailure(input: {
  webrtcSupported: boolean;
  stage: 'support' | 'gather' | 'sdp_or_api' | 'ice_timeout' | 'ice_failed' | 'offer_mismatch';
  candidateStats?: CandidateStats | null;
  errorMessage?: string;
  now?: number;
}): ConnectionDiagnosis {
  const ts = input.now ?? Date.now();
  const rawError = input.errorMessage ? redactSensitiveText(input.errorMessage, 240) : undefined;
  const stats = input.candidateStats ?? undefined;

  if (!input.webrtcSupported || input.stage === 'support') {
    return {
      code: 'UNSUPPORTED_BROWSER',
      category: 'unsupported',
      title: 'Browser does not support direct Wi-Fi',
      explanation:
        'This browser or in-app webview disables RTCPeerConnection, so direct phone-to-phone Wi-Fi cannot start.',
      actionHint:
        'Open the link in Safari or Chrome instead, or keep playing in Offline QR mode (everything works identically).',
      ts,
      candidateStats: stats,
      rawError,
    };
  }

  if (input.stage === 'offer_mismatch') {
    return {
      code: 'OFFER_EXPIRED_OR_USED',
      category: 'network',
      title: 'Pairing QR was already used or expired',
      explanation:
        'Each Live Wi-Fi pairing offer can only connect to one phone. Another friend may have scanned the same QR first, or the Host refreshed it.',
      actionHint:
        'You are already joined in Offline QR mode! If you want Live Wi-Fi, have the Host tap Refresh QR and re-pair from Seats & Sync.',
      ts,
      candidateStats: stats,
      rawError,
    };
  }

  if (input.stage === 'sdp_or_api') {
    return {
      code: 'HANDSHAKE_OR_APP_BUG',
      category: 'bug',
      title: 'Unexpected connection error (possible app bug)',
      explanation:
        'Creating or reading the pairing handshake threw a browser/API error instead of a normal network timeout.',
      actionHint:
        'Continue in Offline QR mode and copy the diagnostic report below to help fix this bug.',
      ts,
      candidateStats: stats,
      rawError,
    };
  }

  if (input.stage === 'gather' || (stats && stats.keptUdpHost === 0)) {
    return {
      code: 'NO_LOCAL_CANDIDATES',
      category: 'network',
      title: 'No local Wi-Fi addresses found',
      explanation:
        'Your browser returned zero usable local network addresses (e.g., Local Network permission denied, cellular-only, VPN active, or strict browser privacy mode).',
      actionHint:
        'Allow Local Network access for Safari/Chrome, connect both devices to the same Wi-Fi or phone hotspot, or play using Offline QR.',
      ts,
      candidateStats: stats,
      rawError,
    };
  }

  if (stats && stats.mdnsLocal > 0 && stats.ipv4Lan === 0) {
    return {
      code: 'MDNS_ONLY_BLOCKED',
      category: 'network',
      title: 'mDNS local address could not be resolved',
      explanation:
        'Your browser hid its LAN IP behind a `.local` mDNS name, which many hotel/guest Wi-Fi routers and mixed iOS/Android networks block.',
      actionHint:
        'Connect both phones to a personal Phone Hotspot (best fix), or keep playing in Offline QR mode.',
      ts,
      candidateStats: stats,
      rawError,
    };
  }

  if (stats && stats.keptUdpHost > 0) {
    return {
      code: 'LAN_BLOCKED_OR_ISOLATED',
      category: 'network',
      title: 'Wi-Fi network blocked direct peer connection',
      explanation:
        'This device found local network addresses, but the router or firewall prevented direct peer-to-peer traffic (common on guest/hotel/train Wi-Fi with AP client isolation or IPv6-only routes).',
      actionHint:
        'Switch to a Phone Hotspot (no internet needed!), or keep playing seamlessly in Offline QR mode.',
      ts,
      candidateStats: stats,
      rawError,
    };
  }

  return {
    code: 'HANDSHAKE_OR_APP_BUG',
    category: 'bug',
    title: 'Direct Wi-Fi connection failed unexpectedly',
    explanation:
      'Direct Wi-Fi pairing failed before connecting, and no clear network-isolation signature was captured on this device.',
    actionHint:
      'Continue in Offline QR mode and share the diagnostic report below if this keeps happening on a hotspot.',
    ts,
    candidateStats: stats,
    rawError,
  };
}

export function recordDiagnosis(diag: ConnectionDiagnosis): void {
  const safeDiag: ConnectionDiagnosis = {
    ...diag,
    rawError: diag.rawError ? redactSensitiveText(diag.rawError, 240) : undefined,
  };
  latestDiagnosisCache = safeDiag;
  writeStorage(DIAG_LATEST_KEY, JSON.stringify(safeDiag));
  logDiag(safeDiag.category === 'bug' ? 'error' : 'warn', 'webrtc', `diagnosis:${safeDiag.code}`, {
    category: safeDiag.category,
    keptUdpHost: safeDiag.candidateStats?.keptUdpHost ?? null,
    ipv4Lan: safeDiag.candidateStats?.ipv4Lan ?? null,
    mdnsLocal: safeDiag.candidateStats?.mdnsLocal ?? null,
    loopbackFiltered: safeDiag.candidateStats?.loopbackFiltered ?? null,
    rawError: safeDiag.rawError ?? null,
  });
}

export function getLatestDiagnosis(): ConnectionDiagnosis | null {
  if (latestDiagnosisCache !== undefined) return latestDiagnosisCache;
  const raw = readStorage(DIAG_LATEST_KEY);
  if (!raw) {
    latestDiagnosisCache = null;
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ConnectionDiagnosis>;
    if (
      parsed &&
      typeof parsed.code === 'string' &&
      VALID_DIAGNOSIS_CODES.has(parsed.code) &&
      typeof parsed.title === 'string' &&
      typeof parsed.explanation === 'string' &&
      typeof parsed.actionHint === 'string' &&
      (parsed.category === 'unsupported' || parsed.category === 'network' || parsed.category === 'bug')
    ) {
      latestDiagnosisCache = {
        ...parsed,
        rawError: typeof parsed.rawError === 'string' ? redactSensitiveText(parsed.rawError, 240) : undefined,
      } as ConnectionDiagnosis;
      return latestDiagnosisCache;
    }
  } catch {
    // fall through to clear
  }
  removeStorage(DIAG_LATEST_KEY);
  latestDiagnosisCache = null;
  return null;
}

export function getDiagnosticEvents(): DiagnosticEvent[] {
  return [...loadEvents()];
}

export function clearDiagnostics(): void {
  eventsCache = [];
  latestDiagnosisCache = null;
  removeStorage(DIAG_LOG_KEY);
  removeStorage(DIAG_LATEST_KEY);
  notifySubscribers();
}

export function subscribeDiagnostics(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

function getAppVersion(): string {
  try {
    return typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : 'dev';
  } catch {
    return 'dev';
  }
}

export function collectCapabilities(): DeviceCapabilities {
  const hasWindow = typeof window !== 'undefined';
  const hasNav = typeof navigator !== 'undefined';
  const hasWakeLock =
    hasNav && typeof (navigator as Navigator & { wakeLock?: { request?: unknown } }).wakeLock?.request === 'function';
  return {
    webrtc: hasWindow && typeof window.RTCPeerConnection === 'function',
    dataChannel:
      hasWindow &&
      typeof window.RTCPeerConnection === 'function' &&
      typeof window.RTCPeerConnection.prototype?.createDataChannel === 'function',
    camera: hasNav && typeof navigator.mediaDevices?.getUserMedia === 'function',
    barcodeDetector:
      hasWindow && typeof (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector === 'function',
    wakeLock: hasWakeLock,
    serviceWorker: hasNav && 'serviceWorker' in navigator,
    swControlled: hasNav && Boolean(navigator.serviceWorker?.controller),
    secureContext: hasWindow ? Boolean(window.isSecureContext) : false,
    online: hasNav ? Boolean(navigator.onLine) : false,
    userAgent: hasNav ? redactSensitiveText(navigator.userAgent, 160) : 'node',
    viewport: hasWindow ? `${window.innerWidth}x${window.innerHeight}` : '0x0',
    origin: hasWindow ? summarizeOriginForReport(window.location.origin) : 'none',
    appVersion: getAppVersion(),
  };
}

export function formatDiagnosticReport(extra?: { role?: string; roomId?: string }): string {
  const caps = collectCapabilities();
  const diag = getLatestDiagnosis();
  const events = getDiagnosticEvents().slice(-40);

  const lines: string[] = [
    '# Confidence Board Diagnostic Report',
    `Generated: ${new Date().toISOString()}`,
    `Version: ${caps.appVersion}`,
  ];
  if (extra?.role) lines.push(`Role: ${extra.role}`);
  if (extra?.roomId) lines.push(`Table: ${extra.roomId}`);

  lines.push(
    '',
    '## Capabilities',
    `- WebRTC: ${caps.webrtc ? 'yes' : 'no'} (DataChannel: ${caps.dataChannel ? 'yes' : 'no'})`,
    `- Camera: ${caps.camera ? 'yes' : 'no'} (BarcodeDetector: ${caps.barcodeDetector ? 'yes' : 'no'})`,
    `- Wake Lock: ${caps.wakeLock ? 'yes' : 'no'}`,
    `- Service Worker: ${caps.serviceWorker ? 'yes' : 'no'} (controlled: ${caps.swControlled ? 'yes' : 'no'})`,
    `- Secure Context: ${caps.secureContext ? 'yes' : 'no'} | Online: ${caps.online ? 'yes' : 'no'}`,
    `- Viewport: ${caps.viewport} | Origin: ${caps.origin}`,
    `- UA: ${caps.userAgent}`,
  );

  if (diag) {
    lines.push(
      '',
      '## Latest Connection Diagnosis',
      `- Code: ${diag.code} (${diag.category})`,
      `- Title: ${diag.title}`,
      `- Explanation: ${diag.explanation}`,
    );
    if (diag.candidateStats) {
      lines.push(`- Candidates: ${JSON.stringify(diag.candidateStats)}`);
    }
    if (diag.rawError) {
      lines.push(`- Error: ${redactSensitiveText(diag.rawError, 240)}`);
    }
  }

  lines.push('', `## Recent Events (${events.length})`);
  if (events.length === 0) {
    lines.push('- (none recorded yet)');
  } else {
    for (const ev of events) {
      const time = safeFormatTime(ev.ts);
      const detail = ev.detail ? ` ${redactSensitiveText(JSON.stringify(ev.detail), 180)}` : '';
      lines.push(`- [${time}] ${ev.level.toUpperCase()} ${ev.area}:${ev.event}${detail}`);
    }
  }
  return lines.join('\n');
}

export function buildGitHubBugReportUrl(
  diagnosis: ConnectionDiagnosis | null = getLatestDiagnosis(),
  extra?: { role?: string; roomId?: string },
): string {
  const safeCode =
    diagnosis && VALID_DIAGNOSIS_CODES.has(diagnosis.code) ? diagnosis.code : null;
  const title = safeCode ? `Connection issue: ${safeCode}` : 'Bug report: Confidence Board';
  const reportLines = formatDiagnosticReport(extra).replace(/```/g, "'''").split('\n');

  // Keep total encoded URL <= MAX_GITHUB_URL_LENGTH by dropping oldest event lines first
  const buildUrl = (lines: string[]): string => {
    const body = ['### What happened?', '', '### Diagnostics', '```markdown', ...lines, '```'].join(
      '\n',
    );
    const params = new URLSearchParams({ title, body });
    return `${GITHUB_ISSUES_NEW_URL}?${params.toString()}`;
  };

  const fullUrl = buildUrl(reportLines);
  if (fullUrl.length <= MAX_GITHUB_URL_LENGTH) return fullUrl;

  const eventsHeaderIdx = reportLines.findIndex((line) => line.startsWith('## Recent Events ('));
  if (eventsHeaderIdx !== -1) {
    const prefixLines = reportLines.slice(0, eventsHeaderIdx + 1);
    const rawEventLines = reportLines.slice(eventsHeaderIdx + 1);
    // Drop noisy low-signal state chatter first so handshake milestones survive the 2000-char URL cap
    const LOW_SIGNAL_EVENT_RE =
      / webrtc:(?:iceGatheringState|signalingState|offer:start|answer:start|peer:created)\b/;
    const filteredEventLines = rawEventLines.filter((line) => !LOW_SIGNAL_EVENT_RE.test(line));
    const filteredDropped = rawEventLines.length - filteredEventLines.length;
    if (filteredDropped > 0) {
      const filteredNotice = `- ... (${filteredDropped} low-signal event${filteredDropped === 1 ? '' : 's'} omitted)`;
      const filteredUrl = buildUrl([...prefixLines, filteredNotice, ...filteredEventLines]);
      if (filteredUrl.length <= MAX_GITHUB_URL_LENGTH) return filteredUrl;
    }

    const eventLines = filteredEventLines.length > 0 ? filteredEventLines : rawEventLines;
    let dropped = 0;
    while (dropped < eventLines.length) {
      dropped += 1;
      const totalDropped = dropped + (eventLines === filteredEventLines ? filteredDropped : 0);
      const omittedNotice = `- ... (${totalDropped} older event${totalDropped === 1 ? '' : 's'} omitted)`;
      const candidateLines = [...prefixLines, omittedNotice, ...eventLines.slice(dropped)];
      const candidateUrl = buildUrl(candidateLines);
      if (candidateUrl.length <= MAX_GITHUB_URL_LENGTH) return candidateUrl;
    }
    // Try prefix without events/notice if header alone barely fits
    const prefixUrl = buildUrl(prefixLines);
    if (prefixUrl.length <= MAX_GITHUB_URL_LENGTH) return prefixUrl;
  }

  let keptLines = reportLines;
  while (keptLines.length > 1) {
    keptLines = keptLines.slice(0, Math.max(1, keptLines.length - 4));
    const url = buildUrl(keptLines);
    if (url.length <= MAX_GITHUB_URL_LENGTH) return url;
  }
  return `${GITHUB_ISSUES_NEW_URL}?${new URLSearchParams({ title, body: '### What happened?\n' }).toString()}`;
}
