import { parseAmount } from '../utils/amounts';

export type SolanaNetwork = 'mainnet' | 'testnet';

export const SOLANA_DECIMALS = 9;
/** 5000 lamports per signature. */
export const SOLANA_FEE_UNITS = 5_000n;
/** Kept back so an account is not drained to zero. */
export const SOLANA_RESERVE_UNITS = 1_000_000n;
export const SOLANA_MIN_SEND = 1n;
export const SOLANA_QUOTE_TTL_MS = 60_000;

/**
 * Hosts the RPC may point at.
 *
 * A paid provider (Helius, Triton, QuickNode, …) is configured per deployment
 * through `SOLANA_RPC_ALLOWED_HOSTS`, so moving provider needs no code change.
 * The allowlist stays explicit because the URL decides where signed
 * transactions are broadcast: an injected host must never be trusted by default.
 */
const DEFAULT_ALLOWED_HOSTS = [
  'api.mainnet-beta.solana.com',
  'api.testnet.solana.com',
  'api.devnet.solana.com',
];

function allowedHosts(): Set<string> {
  const extra = String(process.env.SOLANA_RPC_ALLOWED_HOSTS || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_HOSTS, ...extra]);
}

const bases: Record<
  SolanaNetwork,
  { name: string; testnet: boolean; rpc: string; explorer: string; cluster: string }
> = {
  mainnet: {
    name: 'Solana',
    testnet: false,
    rpc: 'https://api.mainnet-beta.solana.com',
    explorer: 'https://explorer.solana.com',
    cluster: '',
  },
  testnet: {
    name: 'Solana Testnet',
    testnet: true,
    rpc: 'https://api.testnet.solana.com',
    explorer: 'https://explorer.solana.com',
    cluster: '?cluster=testnet',
  },
};

export interface SolanaConfig {
  id: SolanaNetwork;
  name: string;
  testnet: boolean;
  rpc: string;
  explorer: string;
  cluster: string;
  enabled: boolean;
  transfersEnabled: boolean;
  /** Second endpoint used when the primary fails; same allowlist applies. */
  fallbackRpc?: string;
  feeUnits: bigint;
  reserveUnits: bigint;
  minSendUnits: bigint;
  maxSendUnits: bigint;
}

export function isSolanaNetwork(value: string): value is SolanaNetwork {
  return Object.hasOwn(bases, value);
}

function validated(name: string, configured: string): string {
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (url.protocol !== 'https:') throw new Error(`${name} must use HTTPS`);
  if (!allowedHosts().has(url.hostname.toLowerCase()))
    throw new Error(`${name} host is not allowlisted: ${url.hostname}`);
  return url.origin + url.pathname.replace(/\/$/, '');
}

function endpoint(network: SolanaNetwork): string {
  const configured =
    (network === 'mainnet' ? process.env.SOLANA_RPC_URL : process.env.SOLANA_TESTNET_RPC_URL) ||
    bases[network].rpc;
  return validated('SOLANA_RPC_URL', configured);
}

function fallbackEndpoint(network: SolanaNetwork): string | undefined {
  const configured =
    network === 'mainnet'
      ? process.env.SOLANA_RPC_FALLBACK_URL
      : process.env.SOLANA_TESTNET_RPC_FALLBACK_URL;
  return configured ? validated('SOLANA_RPC_FALLBACK_URL', configured) : undefined;
}

export function getSolanaConfig(network: string): SolanaConfig {
  if (!isSolanaNetwork(network)) throw new Error('Unsupported Solana network');
  const base = bases[network];
  const selected = (process.env.SOLANA_NETWORK || 'mainnet').toLowerCase();
  if (selected !== 'mainnet' && selected !== 'testnet')
    throw new Error('SOLANA_NETWORK must be mainnet or testnet');

  const enabled =
    process.env.SOLANA_ENABLED !== 'false' &&
    (network === 'mainnet'
      ? selected === 'mainnet'
      : process.env.SOLANA_TESTNET_ENABLED !== 'false');

  const transfersEnabled =
    enabled &&
    (network === 'mainnet'
      ? process.env.SOLANA_TRANSFERS_ENABLED === 'true'
      : process.env.SOLANA_TESTNET_TRANSFERS_ENABLED !== 'false');

  const rpc = endpoint(network);
  return {
    ...base,
    id: network,
    rpc,
    // The testnet slot may be pointed at devnet (SOLANA_TESTNET_RPC_URL), because
    // Solana testnet faucets only serve SFDP validators. Keep explorer links
    // pointing at the cluster the RPC actually talks to.
    cluster:
      base.cluster && /(^|\.)devnet\./.test(new URL(rpc).hostname)
        ? '?cluster=devnet'
        : base.cluster,
    fallbackRpc: fallbackEndpoint(network),
    enabled,
    transfersEnabled,
    feeUnits: SOLANA_FEE_UNITS,
    reserveUnits: SOLANA_RESERVE_UNITS,
    minSendUnits: SOLANA_MIN_SEND,
    // Testnet faucet balances are meant to be moved freely; mainnet keeps the
    // conservative per-payment cap.
    maxSendUnits: parseAmount(
      process.env.SOLANA_MAX_SEND_SOL || (network === 'testnet' ? '20000' : '100'),
      SOLANA_DECIMALS,
    ),
  };
}
