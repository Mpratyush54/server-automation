/**
 * age X25519 key pairs for encrypted backups (#6), made the same way as `platformctl backup init`
 * and `age-keygen`: 32 random bytes are the identity, the X25519 public key is the recipient, both
 * Bech32-encoded (BIP 173, without the 90-character limit, as age does).
 *
 * The API makes the pair in memory, sends the private half to the admin's browser once and passes
 * only the public half (`age1...`) to platformctl. The private half is never stored or logged.
 */
import crypto from 'crypto';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits(data: Uint8Array | number[], from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    if (v < 0 || v >> from) throw new Error('invalid data');
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max)) {
    throw new Error('invalid padding');
  }
  return out;
}

/** Bech32-encode; an upper-case HRP gives an upper-case string (age identities). */
export function bech32Encode(hrp: string, data: Uint8Array): string {
  const lower = hrp.toLowerCase();
  const words = convertBits(data, 8, 5, true);
  const mod = polymod([...hrpExpand(lower), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >> (5 * (5 - i))) & 31);
  const s = `${lower}1${[...words, ...checksum].map((w) => CHARSET[w]).join('')}`;
  return hrp === lower ? s : s.toUpperCase();
}

/** Decode and verify a Bech32 string; returns its HRP (lower case) and bytes. */
export function bech32Decode(s: string): { hrp: string; data: Buffer } {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) throw new Error('mixed case');
  const str = s.toLowerCase();
  const pos = str.lastIndexOf('1');
  if (pos < 1 || pos + 7 > str.length) throw new Error('invalid separator');
  const hrp = str.slice(0, pos);
  const words: number[] = [];
  for (const ch of str.slice(pos + 1)) {
    const v = CHARSET.indexOf(ch);
    if (v < 0) throw new Error('invalid character');
    words.push(v);
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) throw new Error('invalid checksum');
  return { hrp, data: Buffer.from(convertBits(words.slice(0, -6), 5, 8, false)) };
}

export interface AgeKeyPair {
  /** AGE-SECRET-KEY-1...: show once, never store. */
  identity: string;
  /** age1...: safe to store and pass to platformctl. */
  recipient: string;
}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** The age recipient for a raw 32-byte X25519 identity. */
export function recipientFor(secret: Uint8Array): string {
  if (secret.length !== 32) throw new Error('an age identity is 32 bytes');
  // PKCS#8 wrapper for a raw X25519 private key; Node derives the public key (with the X25519
  // clamping age also applies).
  const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(secret)]);
  const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  der.fill(0);
  const jwk = crypto.createPublicKey(key).export({ format: 'jwk' }) as { x?: string };
  if (!jwk.x) throw new Error('public key unavailable');
  return bech32Encode('age', b64url(jwk.x));
}

/** A new age X25519 key pair. */
export function generateAgeKeyPair(): AgeKeyPair {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  const d = (privateKey.export({ format: 'jwk' }) as { d?: string }).d;
  const x = (publicKey.export({ format: 'jwk' }) as { x?: string }).x;
  if (!d || !x) throw new Error('X25519 key export failed');
  const secret = b64url(d);
  try {
    return { identity: bech32Encode('AGE-SECRET-KEY-', secret), recipient: bech32Encode('age', b64url(x)) };
  } finally {
    secret.fill(0);
  }
}

/** True for a well-formed age X25519 recipient (age1 + 32-byte key). */
export function isAgeRecipient(s: unknown): s is string {
  if (typeof s !== 'string' || !/^age1[0-9a-z]{58}$/.test(s)) return false;
  try {
    const { hrp, data } = bech32Decode(s);
    return hrp === 'age' && data.length === 32;
  } catch {
    return false;
  }
}
