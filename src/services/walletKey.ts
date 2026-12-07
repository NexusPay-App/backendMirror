import { createPrivateKey, createPublicKey, hkdfSync, sign } from 'node:crypto';
import { legacySignerEnabled } from './signingBoundary';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/**
 * One Ed25519 identity per user backs every non-EVM chain. The salt and info
 * string are the ones the TON slice introduced, so existing TON addresses stay
 * stable; Stellar and Solana derive their own addresses from the same public
 * key instead of minting a second wallet.
 *
 * Including Turnkey later only replaces this module: chain code depends on
 * `withWalletKey`, never on how the key is custodied.
 */
const WALLET_KEY_SALT = 'nexuspay/ton';

export interface WalletKey {
  publicKey: Buffer;
  sign: (payload: Buffer) => Buffer;
}

function privateKeyFrom(seed: Buffer) {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function publicKeyFromSeed(seed: Buffer): Buffer {
  const spki = createPublicKey(privateKeyFrom(seed)).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki.subarray(spki.length - 32));
}

/** HKDF-SHA256 over the user's existing key material; never persisted. */
export function deriveWalletSeed(userKey: string, userId: string): Buffer {
  if (!legacySignerEnabled())
    throw Object.assign(
      new Error('Signing is paused until secure custody and wallet migration are verified.'),
      { code: 'SIGNING_MIGRATION_REQUIRED', status: 503 },
    );
  const hex = userKey.startsWith('0x') ? userKey.slice(2) : userKey;
  if (!/^[0-9a-fA-F]{64}$/.test(hex))
    throw new Error('Wallet signing key material is unavailable');
  const ikm = Buffer.from(hex, 'hex');
  try {
    return Buffer.from(
      hkdfSync('sha256', ikm, Buffer.from(WALLET_KEY_SALT), Buffer.from(`v1:${userId}`), 32),
    );
  } finally {
    ikm.fill(0);
  }
}

/** Run `fn` with the user's chain key, then wipe the seed. */
export async function withWalletKey<T>(
  userKey: string,
  userId: string,
  fn: (key: WalletKey) => Promise<T> | T,
): Promise<T> {
  const seed = deriveWalletSeed(userKey, userId);
  const privateKey = privateKeyFrom(seed);
  try {
    return await fn({
      publicKey: publicKeyFromSeed(seed),
      sign: payload => sign(null, payload, privateKey),
    });
  } finally {
    seed.fill(0);
  }
}
