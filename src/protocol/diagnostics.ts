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
const GITHUB_ISSUES_NEW_URL = 'https://github.com/pgrm/confidence-board/issues/new';

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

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

function loadEvents(): DiagnosticEvent[] {
  if (eventsCache !== null) return eventsCache;
  const raw = readStorage(DIAG_LOG_KEY);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        eventsCache = parsed
          .filter(
            (e): e is DiagnosticEvent =>
              Boolean(e) &&
              typeof e === 'object' &&
              typeof (e as DiagnosticEvent).ts === 'number' &&
              typeof (e as DiagnosticEvent).event === 'string',
          )
          .slice(-MAX_DIAG_EVENTS);
        return eventsCache;
      }
    } catch {
      removeStorage(DIAG_LOG_KEY);
    }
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

function sanitizeDetail(
  detail?: Record<string, unknown>,
): Record<string, string | number | boolean | null> | undefined {
  if (!detail) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(detail)) {
    const lk = k.toLowerCase();
    // Never persist secrets, SDP blobs, or raw tokens
    if (lk.includes('token') || lk.includes('secret') || lk.includes('sdp') || lk.includes('pwd')) {
      out[k] = '[redacted]';
      continue;
    }
    if (v === null || typeof v === 'boolean' || typeof v === 'number') {
      out[k] = Number.isNaN(v as number) ? null : (v as number | boolean | null);
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, 180);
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
    event,
    ...(detail ? { detail: sanitizeDetail(detail) } : {}),
  };
  const list = loadEvents();
  list.push(entry);
  if (list.length > MAX_DIAG_EVENTS) {
    list.splice(0, list.length - MAX_DIAG_EVENTS);
  }
  writeStorage(DIAG_LOG_KEY, JSON.stringify(list));

  if (!isTestMode() && typeof console !== 'undefined') {
    const prefix = `[ConfidenceBoard:${area}] ${event}`;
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
  const rawError = input.errorMessage?.slice(0, 240);
  const stats = input.candidateStats ?? undefined;

  if (!input.webrtcSupported || input.stage === 'support') {
    return {
      code: 'UNSUPPORTED_BROWSER',
      category: 'unsupported',
      title: 'Browser does not support local WebRTC',
      explanation:
        'This browser or in-app webview disables RTCPeerConnection, so direct phone-to-phone Wi-Fi cannot start.',
      actionHint:
        'Open the link in Safari or Chrome instead, or just keep playing in Offline QR mode (everything works identically).',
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
      title: 'Unexpected WebRTC error (possible app bug)',
      explanation:
        'Creating or reading the pairing handshake threw a browser/API error instead of a normal network timeout.',
      actionHint:
        'Continue in Offline QR mode and consider copying the diagnostic report below to help fix this bug.',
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
        'Try connecting both phones to a personal Phone Hotspot (best fix), or keep playing in Offline QR mode.',
      ts,
      candidateStats: stats,
      rawError,
    };
  }

  if (stats && stats.ipv4Lan > 0) {
    return {
      code: 'LAN_BLOCKED_OR_ISOLATED',
      category: 'network',
      title: 'Wi-Fi network blocked direct peer connection',
      explanation:
        'Both devices found local LAN addresses, but the router or firewall prevented them from talking directly (common on guest/hotel/train Wi-Fi with AP client isolation).',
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
    title: 'WebRTC connection failed unexpectedly',
    explanation:
      'Direct Wi-Fi pairing failed before the DataChannel opened, and no clear network-isolation signature was captured.',
    actionHint:
      'Continue in Offline QR mode and share the diagnostic report below if this keeps happening on a hotspot.',
    ts,
    candidateStats: stats,
    rawError,
  };
}

export function recordDiagnosis(diag: ConnectionDiagnosis): void {
  latestDiagnosisCache = diag;
  writeStorage(DIAG_LATEST_KEY, JSON.stringify(diag));
  logDiag(diag.category === 'bug' ? 'error' : 'warn', 'webrtc', `diagnosis:${diag.code}`, {
    category: diag.category,
    keptUdpHost: diag.candidateStats?.keptUdpHost ?? null,
    ipv4Lan: diag.candidateStats?.ipv4Lan ?? null,
    mdnsLocal: diag.candidateStats?.mdnsLocal ?? null,
    loopbackFiltered: diag.candidateStats?.loopbackFiltered ?? null,
    rawError: diag.rawError ?? null,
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
    const parsed = JSON.parse(raw) as ConnectionDiagnosis;
    if (parsed && typeof parsed.code === 'string' && typeof parsed.title === 'string') {
      latestDiagnosisCache = parsed;
      return parsed;
    }
  } catch {
    removeStorage(DIAG_LATEST_KEY);
  }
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
    userAgent: hasNav ? navigator.userAgent.slice(0, 160) : 'node',
    viewport: hasWindow ? `${window.innerWidth}x${window.innerHeight}` : '0x0',
    origin: hasWindow ? window.location.origin : 'none',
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
    extra?.role ? `Role: ${extra.role}` : '',
    extra?.roomId ? `Room: ${extra.roomId}` : '',
    '',
    '## Capabilities',
    `- WebRTC: ${caps.webrtc ? 'yes' : 'no'} (DataChannel: ${caps.dataChannel ? 'yes' : 'no'})`,
    `- Camera: ${caps.camera ? 'yes' : 'no'} (BarcodeDetector: ${caps.barcodeDetector ? 'yes' : 'no'})`,
    `- Wake Lock: ${caps.wakeLock ? 'yes' : 'no'}`,
    `- Service Worker: ${caps.serviceWorker ? 'yes' : 'no'} (controlled: ${caps.swControlled ? 'yes' : 'no'})`,
    `- Secure Context: ${caps.secureContext ? 'yes' : 'no'} | Online: ${caps.online ? 'yes' : 'no'}`,
    `- Viewport: ${caps.viewport} | Origin: ${caps.origin}`,
    `- UA: ${caps.userAgent}`,
  ].filter((l) => l !== '');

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
      lines.push(`- Error: ${diag.rawError}`);
    }
  }

  lines.push('', `## Recent Events (${events.length})`);
  if (events.length === 0) {
    lines.push('- (none recorded yet)');
  } else {
    for (const ev of events) {
      const time = new Date(ev.ts).toISOString().slice(11, 23);
      const detail = ev.detail ? ` ${JSON.stringify(ev.detail)}` : '';
      lines.push(`- [${time}] ${ev.level.toUpperCase()} ${ev.area}:${ev.event}${detail}`);
    }
  }
  return lines.join('\n');
}

export function buildGitHubBugReportUrl(
  diagnosis: ConnectionDiagnosis | null = getLatestDiagnosis(),
  extra?: { role?: string; roomId?: string },
): string {
  const title = diagnosis
    ? `WebRTC / Join issue: ${diagnosis.code}`
    : 'Bug report: Confidence Board';
  const rawBody = [
    '### What happened?',
    '_(Describe briefly what you did and what you expected)_',
    '',
    '### Diagnostics',
    '```markdown',
    formatDiagnosticReport(extra).slice(0, 1400),
    '```',
  ].join('\n');
  const body = rawBody.slice(0, 1800);
  const params = new URLSearchParams({ title, body });
  return `${GITHUB_ISSUES_NEW_URL}?${params.toString()}`;
}
