import { hkdfSync } from 'node:crypto';
import { keyPairFromSeed } from '@ton/crypto';
import { legacySignerEnabled } from './signingBoundary';

export interface TonKeyPair {
  publicKey: Buffer;
  secretKey: Buffer;
}

/**
 * Derive the user's Ed25519 key for TON.
 *
 * TON uses a different curve than the EVM key, so the existing secp256k1 bytes
 * must never be reused as a TON key. HKDF with a per-user info string gives a
 * deterministic, domain-separated seed that is never persisted.
 */
function deriveTonSeed(userKey: string, userId: string): Buffer {
  if (!legacySignerEnabled())
    throw Object.assign(
      new Error('Signing is paused until secure custody and wallet migration are verified.'),
      { code: 'SIGNING_MIGRATION_REQUIRED', status: 503 },
    );
  const hex = userKey.startsWith('0x') ? userKey.slice(2) : userKey;
  if (!/^[0-9a-fA-F]{64}$/.test(hex))
    throw new Error('TON signing key material is unavailable');
  const ikm = Buffer.from(hex, 'hex');
  try {
    return Buffer.from(
      hkdfSync(
        'sha256',
        ikm,
        Buffer.from('nexuspay/ton'),
        Buffer.from(`v1:${userId}`),
        32,
      ),
    );
  } finally {
    ikm.fill(0);
  }
}

/**
 * Run `fn` with the derived key pair, then zero the key material. Errors from
 * `fn` propagate unchanged; the caller maps them to safe payment errors.
 */
export async function withTonKey<T>(
  userKey: string,
  userId: string,
  fn: (key: TonKeyPair) => Promise<T> | T,
): Promise<T> {
  const seed = deriveTonSeed(userKey, userId);
  const key = keyPairFromSeed(seed);
  seed.fill(0);
  try {
    return await fn(key);
  } finally {
    key.secretKey.fill(0);
    key.publicKey.fill(0);
  }
}
