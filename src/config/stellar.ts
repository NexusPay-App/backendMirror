import { parseAmount } from '../utils/amounts';

export type StellarNetwork = 'mainnet' | 'testnet';

export const STELLAR_DECIMALS = 7;
/** 1000 stroops = 0.0001 XLM, headroom over the 100-stroop base fee. */
export const STELLAR_FEE_UNITS = 1_000n;
/** Base reserve kept for account existence: 1 XLM. */
export const STELLAR_RESERVE_UNITS = 10_000_000n;
export const STELLAR_MIN_SEND = 1n;
export const STELLAR_QUOTE_TTL_MS = 60_000;
export const STELLAR_MEMO_MAX_BYTES = 28;

const ALLOWED_HOSTS = new Set(['horizon.stellar.org', 'horizon-testnet.stellar.org']);

const bases: Record<
  StellarNetwork,
  { name: string; testnet: boolean; horizon: string; passphrase: string; explorer: string }
> = {
  mainnet: {
    name: 'Stellar',
    testnet: false,
    horizon: 'https://horizon.stellar.org',
    passphrase: 'Public Global Stellar Network ; September 2015',
    explorer: 'https://stellar.expert/explorer/public',
  },
  testnet: {
    name: 'Stellar Testnet',
    testnet: true,
    horizon: 'https://horizon-testnet.stellar.org',
    passphrase: 'Test SDF Network ; September 2015',
    explorer: 'https://stellar.expert/explorer/testnet',
  },
};

export interface StellarConfig {
  id: StellarNetwork;
  name: string;
  testnet: boolean;
  horizon: string;
  passphrase: string;
  explorer: string;
  enabled: boolean;
  transfersEnabled: boolean;
  feeUnits: bigint;
  reserveUnits: bigint;
  minSendUnits: bigint;
  maxSendUnits: bigint;
}

export function isStellarNetwork(value: string): value is StellarNetwork {
  return Object.hasOwn(bases, value);
}

function endpoint(network: StellarNetwork): string {
  const configured =
    (network === 'mainnet'
      ? process.env.STELLAR_HORIZON_URL_MAINNET
      : process.env.STELLAR_HORIZON_URL_TESTNET) || bases[network].horizon;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error('STELLAR_HORIZON_URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('STELLAR_HORIZON_URL must use HTTPS');
  if (!ALLOWED_HOSTS.has(url.hostname))
    throw new Error(`STELLAR_HORIZON_URL host is not allowlisted: ${url.hostname}`);
  return `${url.origin}${url.pathname.replace(/\/$/, '')}`;
}

/**
 * Stellar needs no API key, so reads are on by default. Mainnet debits stay off
 * until explicitly enabled; testnet debits are on unless switched off, because
 * testnet funds have no value.
 */
export function getStellarConfig(network: string): StellarConfig {
  if (!isStellarNetwork(network)) throw new Error('Unsupported Stellar network');
  const base = bases[network];
  const selected = (process.env.STELLAR_NETWORK || 'mainnet').toLowerCase();
  if (selected !== 'mainnet' && selected !== 'testnet')
    throw new Error('STELLAR_NETWORK must be mainnet or testnet');

  const enabled =
    process.env.STELLAR_ENABLED !== 'false' &&
    (network === 'mainnet'
      ? selected === 'mainnet'
      : process.env.STELLAR_TESTNET_ENABLED !== 'false');

  const transfersEnabled =
    enabled &&
    (network === 'mainnet'
      ? process.env.STELLAR_TRANSFERS_ENABLED === 'true'
      : process.env.STELLAR_TESTNET_TRANSFERS_ENABLED !== 'false');

  return {
    ...base,
    id: network,
    horizon: endpoint(network),
    enabled,
    transfersEnabled,
    feeUnits: STELLAR_FEE_UNITS,
    reserveUnits: STELLAR_RESERVE_UNITS,
    minSendUnits: STELLAR_MIN_SEND,
    // Testnet faucets hand out 10,000 XLM; the mainnet-style per-payment cap
    // would reject a normal faucet-sized transfer. Mainnet stays conservative.
    maxSendUnits: parseAmount(
      process.env.STELLAR_MAX_SEND_XLM || (network === 'testnet' ? '20000' : '100'),
      STELLAR_DECIMALS,
    ),
  };
}
