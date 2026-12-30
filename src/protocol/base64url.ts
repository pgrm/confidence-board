const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(input: string, maxLength: number): Uint8Array {
  if (!input || input.length > maxLength || !BASE64URL_RE.test(input)) {
    throw new Error('Malformed base64url payload.');
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  if (padLen === 3) {
    throw new Error('Invalid base64url length.');
  }
  try {
    const binary = atob(padded + '='.repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    throw new Error('Failed to decode base64url payload.');
  }
}

export function encodeUtf8(str: string): Uint8Array {
  return utf8Encoder.encode(str);
}

export function decodeUtf8Fatal(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

export function utf8ByteLength(str: string): number {
  return utf8Encoder.encode(str).byteLength;
}
