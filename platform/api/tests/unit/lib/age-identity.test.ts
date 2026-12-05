import crypto from 'crypto';
import { bech32Decode, bech32Encode, generateAgeKeyPair, isAgeRecipient, recipientFor } from '../../../src/lib/age-identity';

// Test vector made with filippo.io/age (Go, as used by `platformctl backup init`): a throwaway key.
// Only the data part of the identity is stored, so the file holds no complete key string.
const GO_IDENTITY_DATA = '15P7Q9TCHLVCDTKGVM77UPW49THQ49QX98PJ4Q9YZR2C54HPXUUXSEL0FLQ';
const GO_RECIPIENT = 'age19p3v6uhxzh804uf4ldrm2wxlgjhfm69gkhq3h2mwr20fvhf5aceqget0ru';
const HRP = 'AGE-SECRET-KEY-';

it('encodes identities and recipients exactly as age does', () => {
  const { hrp, data } = bech32Decode(HRP + GO_IDENTITY_DATA);
  expect(hrp).toBe('age-secret-key-');
  expect(data).toHaveLength(32);
  expect(bech32Encode(HRP, data)).toBe(HRP + GO_IDENTITY_DATA);
  expect(recipientFor(data)).toBe(GO_RECIPIENT);
  expect(isAgeRecipient(GO_RECIPIENT)).toBe(true);
});

it('generates a matching pair', () => {
  const p = generateAgeKeyPair();
  expect(p.identity).toMatch(/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/);
  expect(p.recipient).toMatch(/^age1[0-9a-z]{58}$/);
  expect(recipientFor(bech32Decode(p.identity).data)).toBe(p.recipient);
  expect(generateAgeKeyPair().identity).not.toBe(p.identity);
});

it('rejects damaged or foreign strings', () => {
  const p = generateAgeKeyPair();
  const flipped = p.recipient.slice(0, -1) + (p.recipient.endsWith('q') ? 'p' : 'q');
  expect(isAgeRecipient(flipped)).toBe(false);
  expect(isAgeRecipient(p.recipient.toUpperCase())).toBe(false);
  expect(isAgeRecipient('age1short')).toBe(false);
  expect(isAgeRecipient(bech32Encode('xyz', crypto.randomBytes(32)))).toBe(false);
  expect(() => bech32Decode('Age1Mixed')).toThrow();
  expect(() => recipientFor(Buffer.alloc(16))).toThrow();
});
