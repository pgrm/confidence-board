import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  anonymizeHostAddress,
  buildGitHubBugReportUrl,
  classifyConnectionFailure,
  clearDiagnostics,
  formatDiagnosticReport,
  getDiagnosticEvents,
  getLatestDiagnosis,
  logDiag,
  recordDiagnosis,
  redactSensitiveText,
} from '../src/protocol/diagnostics';
import { inspectSdpCandidates } from '../src/protocol/sdpCodec';

describe('diagnostics & root-cause classifier', () => {
  beforeEach(() => {
    clearDiagnostics();
  });

  it('anonymizes IP addresses and mDNS hostnames without leaking raw LAN IPs', () => {
    expect(anonymizeHostAddress('192.168.1.42')).toBe('192.168.x.x');
    expect(anonymizeHostAddress('10.20.30.40')).toBe('10.x.x.x');
    expect(anonymizeHostAddress('172.16.5.9')).toBe('172.x.x.x');
    expect(anonymizeHostAddress('1234abcd.local')).toBe('mdns:.local');
    expect(anonymizeHostAddress('127.0.0.1')).toBe('loopback');
    expect(anonymizeHostAddress('::1')).toBe('loopback');
    expect(anonymizeHostAddress('fe80::1234')).toBe('ipv6-link-local');
    expect(anonymizeHostAddress('2001:db8::1')).toBe('ipv6-global');
  });

  it('inspects SDP candidate mixes accurately', () => {
    const sdp = [
      'a=candidate:1 1 udp 100 192.168.1.10 5000 typ host',
      'a=candidate:2 1 udp 100 abcdef.local 5001 typ host',
      'a=candidate:3 1 udp 100 127.0.0.1 5002 typ host',
      'a=candidate:4 1 tcp 100 192.168.1.10 9 typ host',
      'a=candidate:5 1 udp 100 203.0.113.5 5003 typ srflx',
      'a=candidate:6 1 udp 100 fe80::1 5004 typ host',
    ].join('\r\n');

    expect(inspectSdpCandidates(sdp)).toEqual({
      totalRaw: 6,
      keptUdpHost: 3,
      ipv4Lan: 1,
      mdnsLocal: 1,
      ipv4Other: 0,
      ipv6Global: 0,
      ipv6LinkLocal: 1,
      loopbackFiltered: 1,
      tcpFiltered: 1,
      srflxOrRelay: 1,
    });
  });

  it('classifies unsupported browser vs mDNS block vs LAN isolation vs offer mismatch vs bug', () => {
    expect(
      classifyConnectionFailure({ webrtcSupported: false, stage: 'support' }).code,
    ).toBe('UNSUPPORTED_BROWSER');

    expect(
      classifyConnectionFailure({ webrtcSupported: true, stage: 'offer_mismatch' }).code,
    ).toBe('OFFER_EXPIRED_OR_USED');

    expect(
      classifyConnectionFailure({ webrtcSupported: true, stage: 'sdp_or_api' }).category,
    ).toBe('bug');

    expect(
      classifyConnectionFailure({
        webrtcSupported: true,
        stage: 'gather',
        candidateStats: inspectSdpCandidates('a=candidate:1 1 udp 1 127.0.0.1 5000 typ host'),
      }).code,
    ).toBe('NO_LOCAL_CANDIDATES');

    expect(
      classifyConnectionFailure({
        webrtcSupported: true,
        stage: 'ice_timeout',
        candidateStats: inspectSdpCandidates('a=candidate:1 1 udp 1 uuid.local 5000 typ host'),
      }).code,
    ).toBe('MDNS_ONLY_BLOCKED');

    expect(
      classifyConnectionFailure({
        webrtcSupported: true,
        stage: 'ice_timeout',
        candidateStats: inspectSdpCandidates('a=candidate:1 1 udp 1 192.168.0.5 5000 typ host'),
      }).code,
    ).toBe('LAN_BLOCKED_OR_ISOLATED');

    expect(
      classifyConnectionFailure({
        webrtcSupported: true,
        stage: 'ice_failed',
        candidateStats: null,
      }).category,
    ).toBe('bug');
  });

  it('redacts secret-like fields & inline IPs/tokens, caps ring buffer at 200, bounds GitHub URL <= 2000 chars', () => {
    logDiag('info', 'webrtc', 'test_redact', {
      authToken: 'super_secret',
      sdp: 'v=0...',
      msg: 'Failed reaching 192.168.1.42 and abcdef.local with E1:SECRETTOKEN',
      combined: 'Bad QR C1:E1:SECRETJOIN_1.W1:SECRETANS_2',
      elapsedMs: 120,
    });
    expect(getDiagnosticEvents()[0]?.detail).toEqual({
      authToken: '[redacted]',
      sdp: '[redacted]',
      msg: 'Failed reaching 192.168.x.x and mdns:.local with [token]',
      combined: 'Bad QR [token]',
      elapsedMs: 120,
    });
    expect(
      redactSensitiveText('UA Chrome/134.0.0.0 CriOS/134.0.0.0 Safari/537.36 vs https://192.168.1.5 and 10.0.0.4'),
    ).toBe('UA Chrome/134.0.0.0 CriOS/134.0.0.0 Safari/537.36 vs https://192.168.x.x and 10.x.x.x');
    expect(redactSensitiveText('host/192.168.1.1')).toBe('host/192.168.x.x');
    expect(redactSensitiveText('http://proxy/10.0.0.1')).toBe('http://proxy/10.x.x.x');
    expect(redactSensitiveText('peer/172.16.0.5:8080')).toBe('peer/172.x.x.x:8080');
    expect(redactSensitiveText('a/10.0.0.4')).toBe('a/10.x.x.x');

    for (let i = 0; i < 230; i++) {
      logDiag('info', 'session', `evt_${i}`);
    }
    expect(getDiagnosticEvents()).toHaveLength(200);

    const diag = classifyConnectionFailure({
      webrtcSupported: true,
      stage: 'ice_timeout',
      candidateStats: inspectSdpCandidates('a=candidate:1 1 udp 1 192.168.1.42 5000 typ host'),
      errorMessage: 'Timeout reaching 192.168.1.42',
    });
    recordDiagnosis(diag);
    expect(getLatestDiagnosis()?.code).toBe('LAN_BLOCKED_OR_ISOLATED');

    const report = formatDiagnosticReport({ role: 'host', roomId: 'K7M2P9' });
    expect(report).toContain('Confidence Board Diagnostic Report');
    expect(report).toContain('LAN_BLOCKED_OR_ISOLATED');
    expect(report).not.toContain('192.168.1.42');
    expect(report).not.toContain('SECRETTOKEN');

    const url = buildGitHubBugReportUrl(diag, { role: 'host', roomId: 'K7M2P9' });
    expect(url).toContain('https://github.com/pgrm/confidence-board/issues/new');
    expect(url).toContain('LAN_BLOCKED_OR_ISOLATED');
    expect(url.length).toBeLessThanOrEqual(2000);
  });

  it('anonymizes IPv6-literal origins and keeps newest events when truncating GitHub issue URL', () => {
    const origLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { origin: 'https://[2001:db8::1234]:8443', href: 'https://[2001:db8::1234]:8443/' },
    });
    try {
      for (let i = 0; i < 40; i++) {
        logDiag('info', 'session', `evt_${String(i).padStart(2, '0')}`, { idx: i });
      }
      const diag = classifyConnectionFailure({
        webrtcSupported: true,
        stage: 'ice_timeout',
        candidateStats: inspectSdpCandidates('a=candidate:1 1 udp 1 192.168.1.42 5000 typ host'),
      });
      recordDiagnosis(diag);

      const report = formatDiagnosticReport({ role: 'host', roomId: 'K7M2P9' });
      expect(report).not.toContain('2001:db8::1234');
      expect(report).toContain('https://[ipv6-global]');

      const url = buildGitHubBugReportUrl(diag, { role: 'host', roomId: 'K7M2P9' });
      expect(url.length).toBeLessThanOrEqual(2000);
      expect(url).not.toContain('2001%3Adb8');
      expect(url).not.toContain('2001:db8::1234');
      expect(url).toContain('evt_39');
      expect(url).not.toContain('evt_00');
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: origLocation,
      });
    }
  });

  it('summarizes all origin types, notifies subscribers, recovers corrupt storage, and caps extreme reports', async () => {
    const {
      collectCapabilities,
      redactSensitiveText,
      subscribeDiagnostics,
    } = await import('../src/protocol/diagnostics');

    let calls = 0;
    const unsub = subscribeDiagnostics(() => {
      calls += 1;
    });
    logDiag('info', 'session', 'sub_test');
    expect(calls).toBe(1);
    unsub();
    logDiag('info', 'session', 'sub_test_2');
    expect(calls).toBe(1);

    expect(anonymizeHostAddress('203.0.113.9')).toBe('ipv4-other');
    expect(anonymizeHostAddress('not-an-ip')).toBe('unknown');
    expect(anonymizeHostAddress('')).toBe('empty');
    expect(redactSensitiveText('bad ``` block and fe80::1234', 18)).toHaveLength(18);
    expect(redactSensitiveText('bad ``` block and fe80::1234', 80)).not.toContain('```');

    const origLocation = window.location;
    const checkOrigin = (origin: string, expected: string) => {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { origin, href: `${origin}/` },
      });
      expect(collectCapabilities().origin).toBe(expected);
    };
    try {
      checkOrigin('http://localhost:5173', 'http://loopback');
      checkOrigin('https://192.168.1.5:8443', 'https://192.168.x.x');
      checkOrigin('https://phone.local', 'https://mdns:.local');
      checkOrigin('https://box.example-tailnet.ts.net', 'https://[tailnet]');
      checkOrigin('https://pgrm.github.io', 'https://pgrm.github.io');
      checkOrigin('not-a-valid-url', 'none');
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: origLocation,
      });
    }

    // Cold-start corrupt localStorage recovery via fresh module instance (no clearDiagnostics first)
    localStorage.setItem('cb_diag_log_v1', '{broken');
    localStorage.setItem('cb_diag_latest_v1', JSON.stringify({ code: 'NOT_REAL' }));
    vi.resetModules();
    const freshDiag = await import('../src/protocol/diagnostics');
    expect(freshDiag.getDiagnosticEvents()).toEqual([]);
    expect(freshDiag.getLatestDiagnosis()).toBeNull();
    freshDiag.clearDiagnostics();

    // Very long rawError is recorded and included in decoded report body while URL stays <= 2000 chars
    const longDiag = classifyConnectionFailure({
      webrtcSupported: true,
      stage: 'sdp_or_api',
      errorMessage: 'E'.repeat(1800),
    });
    recordDiagnosis(longDiag);
    const url = buildGitHubBugReportUrl(longDiag, { role: 'host', roomId: 'ABCDEF' });
    expect(url.length).toBeLessThanOrEqual(2000);
    const longBody = new URL(url).searchParams.get('body') ?? '';
    expect(longBody).toContain('EEEEEEEE');
  });

  it('redacts compressed IPv6 addresses while leaving std::option and 12:34:56 unchanged', () => {
    const diag = classifyConnectionFailure({
      webrtcSupported: true,
      stage: 'sdp_or_api',
      errorMessage:
        'Connect failed for fe80::1234, 2001:db8::1, 2001:db8:1::, fe80::1c2a:3b4c:5d6e:7f80 at 12:34:56 (std::option)',
    });
    recordDiagnosis(diag);

    const report = formatDiagnosticReport({ role: 'player', roomId: 'ABCDEF' });
    const body = new URL(buildGitHubBugReportUrl(diag, { role: 'player', roomId: 'ABCDEF' }))
      .searchParams.get('body') ?? '';

    for (const out of [report, body]) {
      expect(out).not.toContain('fe80::1234');
      expect(out).not.toContain('2001:db8::1');
      expect(out).not.toContain('2001:db8:1::');
      expect(out).not.toContain('fe80::1c2a:3b4c:5d6e:7f80');
      expect(out).toContain('12:34:56');
      expect(out).toContain('std::option');
    }
  });

  it('prefers dropping noisy state chatter before handshake milestones when truncating bug report URLs', () => {
    logDiag('info', 'webrtc', 'peer:created', { peerId: 'p1' });
    logDiag('info', 'webrtc', 'answer:start', { peerId: 'p1' });
    logDiag('info', 'webrtc', 'answer:ready', { peerId: 'p1', keptUdpHost: 6 });
    for (let i = 0; i < 15; i++) {
      logDiag('info', 'webrtc', 'iceGatheringState', { peerId: 'p1', state: `gathering_${i}` });
      logDiag('info', 'webrtc', 'signalingState', { peerId: 'p1', state: `stable_${i}` });
    }
    logDiag('warn', 'webrtc', 'connectionState', { peerId: 'p1', state: 'failed' });

    const diag = classifyConnectionFailure({
      webrtcSupported: true,
      stage: 'ice_failed',
      candidateStats: inspectSdpCandidates('a=candidate:1 1 udp 1 192.168.1.5 5000 typ host'),
      errorMessage: 'Player WebRTC transitioned to failed',
    });
    const url = buildGitHubBugReportUrl(diag, { role: 'player', roomId: '2MHB9X' });
    expect(url.length).toBeLessThanOrEqual(2000);
    const body = new URL(url).searchParams.get('body') ?? '';
    expect(body).toContain('webrtc:answer:ready');
    expect(body).toContain('webrtc:connectionState');
    expect(body).not.toContain('webrtc:iceGatheringState');
    expect(body).not.toContain('webrtc:signalingState');
  });
});
