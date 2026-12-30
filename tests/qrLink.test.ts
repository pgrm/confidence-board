import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildHostSnapshot, createInitialRoom } from '../src/engine/reducer';
import { decodeRpcQr, encodeRpcQr } from '../src/protocol/qrCodec';
import {
  buildOfferQrLink,
  buildSyncQrLink,
  extractOfferPayload,
  extractRpcToken,
  getAppBaseUrl,
  isDeepLinkUrl,
  normalizeHttpBaseUrl,
  parseQrLinkOrToken,
} from '../src/protocol/qrLink';
import { compressSdp, decompressSdp } from '../src/protocol/sdpCodec';

const SAMPLE_OFFER_SDP = [
  'v=0',
  'o=- 123456789 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:AbCd1234',
  'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
  'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
  'a=end-of-candidates',
].join('\r\n') + '\r\n';

describe('qrLink deep-link helpers', () => {
  it('normalizes HTTP(S) base URLs and rejects non-HTTP origins', () => {
    expect(getAppBaseUrl({ origin: 'https://pgrm.github.io', pathname: '/confidence-board/' })).toBe(
      'https://pgrm.github.io/confidence-board/',
    );
    expect(getAppBaseUrl({ origin: 'http://127.0.0.1:4173', pathname: '/' })).toBe(
      'http://127.0.0.1:4173/',
    );
    expect(getAppBaseUrl({ origin: 'null', pathname: '/index.html' })).toBeNull();
    expect(getAppBaseUrl({ origin: 'file://', pathname: '/index.html' })).toBeNull();
    expect(getAppBaseUrl(null)).toBeNull();

    expect(normalizeHttpBaseUrl('https://pgrm.github.io/confidence-board/?x=1#old')).toBe(
      'https://pgrm.github.io/confidence-board/',
    );
    expect(normalizeHttpBaseUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeHttpBaseUrl('not-a-url')).toBeNull();
  });

  it('builds unencoded fragment deep links and falls back to raw tokens when base is missing', () => {
    const base = 'https://pgrm.github.io/confidence-board/';
    const offerToken = compressSdp({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    const offerLink = buildOfferQrLink('k7m2p9', offerToken, base);

    expect(offerLink).toBe(`${base}#r=K7M2P9&w=${offerToken}`);
    expect(offerLink.includes('W1%3A')).toBe(false);
    expect(isDeepLinkUrl(offerLink)).toBe(true);
    expect(isDeepLinkUrl(offerToken)).toBe(false);

    expect(buildOfferQrLink('K7M2P9', offerToken, null)).toBe(offerToken);
    expect(buildOfferQrLink('BAD ROOM!', offerToken, base)).toBe(offerToken);

    const snap = buildHostSnapshot(createInitialRoom('Alice'));
    const syncToken = encodeRpcQr(snap);
    const syncLink = buildSyncQrLink(syncToken, base);
    expect(syncLink).toBe(`${base}#e=${syncToken}`);
    expect(isDeepLinkUrl(syncLink)).toBe(true);
    expect(buildSyncQrLink(syncToken, null)).toBe(syncToken);
  });

  it('parses raw codes, #fragments, percent-encoded colons, and rejects query-string fallbacks', () => {
    const offerToken = compressSdp({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    expect(extractOfferPayload(offerToken)).toEqual({ token: offerToken });
    expect(extractOfferPayload(`#r=AB12CD&w=${offerToken}`)).toEqual({
      token: offerToken,
      roomId: 'AB12CD',
    });
    expect(
      extractOfferPayload(
        `https://pgrm.github.io/confidence-board/#r=ab12cd&w=${encodeURIComponent(offerToken)}`,
      ),
    ).toEqual({ token: offerToken, roomId: 'AB12CD' });
    // Query-string `?` payloads are rejected to keep tokens off HTTP logs & referrers
    expect(
      extractOfferPayload(`https://pgrm.github.io/confidence-board/?r=AB12CD&w=${offerToken}`),
    ).toBeNull();
    // Duplicate params or co-occurring w+e are rejected as ambiguous
    expect(parseQrLinkOrToken(`#r=AAA111&r=BBB222&w=${offerToken}`)).toBeNull();
    expect(parseQrLinkOrToken(`#w=${offerToken}&e=E1:AAAA`)).toBeNull();
    // Case-insensitive HTTP(S) check
    expect(isDeepLinkUrl(`HTTPS://pgrm.github.io/confidence-board/#r=AB12CD&w=${offerToken}`)).toBe(
      true,
    );
    expect(isDeepLinkUrl(`#r=AB12CD&w=${offerToken}`)).toBe(false);

    // Malformed percent-encoding & stray `+` (decoded as space)
    expect(parseQrLinkOrToken('#r=%ZZ&w=W1:BAD')).toEqual({ kind: 'offer', token: 'W1:BAD' });
    expect(extractOfferPayload(`#r=AB12CD&w=W1:a+b`)?.token).toBe('W1:a b');

    const syncToken = encodeRpcQr(buildHostSnapshot(createInitialRoom('Alice')));
    expect(extractRpcToken(syncToken)).toBe(syncToken);
    expect(extractRpcToken(`https://pgrm.github.io/confidence-board/#e=${syncToken}`)).toBe(
      syncToken,
    );
    expect(extractRpcToken(`#e=${encodeURIComponent(syncToken)}`)).toBe(syncToken);
    expect(
      extractRpcToken(`https://pgrm.github.io/confidence-board/?e=${syncToken}`),
    ).toBeNull();

    // Specific error messages when wrong link kind is fed to codec
    expect(() => decodeRpcQr(`https://pgrm.github.io/confidence-board/#r=AB12CD&w=${offerToken}`)).toThrow(
      /WebRTC pairing Offer/i,
    );
    expect(() => decompressSdp(`https://pgrm.github.io/confidence-board/#e=${syncToken}`)).toThrow(
      /Sync\/RPC/i,
    );
    // Token parameter injection guard on builders
    expect(buildOfferQrLink('AB12CD', 'W1:abc&e=E1:evil', 'https://example.com/')).toBe(
      'W1:abc&e=E1:evil',
    );
    expect(buildSyncQrLink('E1:abc#frag', 'https://example.com/')).toBe('E1:abc#frag');

    expect(parseQrLinkOrToken('javascript:alert(1)#e=E1:ABC')).toBeNull();
    expect(parseQrLinkOrToken('')).toBeNull();
    expect(parseQrLinkOrToken('x'.repeat(25000))).toBeNull();
    expect(parseQrLinkOrToken('https://example.com/#foo=bar')).toBeNull();
  });

  it('integrates transparently into decodeRpcQr and decompressSdp', () => {
    const base = 'https://pgrm.github.io/confidence-board/';
    const offerToken = compressSdp({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    const offerLink = buildOfferQrLink('K7M2P9', offerToken, base);

    const decodedOffer = decompressSdp(offerLink);
    expect(decodedOffer.type).toBe('offer');
    expect(decodedOffer.sdp).toContain('192.168.1.42');

    const snap = buildHostSnapshot(createInitialRoom('Alice'));
    const syncLink = buildSyncQrLink(encodeRpcQr(snap), base);
    expect(decodeRpcQr(syncLink)).toEqual(snap);
  });

  it('property-tests lossless round-trips and crash-free arbitrary parsing', () => {
    const safeBaseArb = fc
      .constantFrom(
        'https://pgrm.github.io/confidence-board/',
        'https://example.com/',
        'http://127.0.0.1:4173/',
        'http://localhost:5173/app/',
      );
    const roomArb = fc.stringMatching(/^[A-Z0-9]{1,12}$/);
    const offerToken = compressSdp({ type: 'offer', sdp: SAMPLE_OFFER_SDP });

    fc.assert(
      fc.property(safeBaseArb, roomArb, (base, roomId) => {
        const link = buildOfferQrLink(roomId, offerToken, base);
        const extracted = extractOfferPayload(link);
        expect(extracted).toEqual({ token: offerToken, roomId });
        expect(decompressSdp(link).type).toBe('offer');
      }),
      { numRuns: 50 },
    );

    const nameArb = fc.string({ minLength: 1, maxLength: 16 });
    fc.assert(
      fc.property(safeBaseArb, nameArb, (base, hostName) => {
        const snap = buildHostSnapshot(createInitialRoom(hostName));
        const link = buildSyncQrLink(encodeRpcQr(snap), base);
        expect(decodeRpcQr(link)).toEqual(snap);
      }),
      { numRuns: 50 },
    );

    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (raw) => {
        const res = parseQrLinkOrToken(raw);
        if (res !== null) {
          expect(['offer', 'rpc']).toContain(res.kind);
          expect(typeof res.token).toBe('string');
        }
      }),
      { numRuns: 200 },
    );
  });
});
