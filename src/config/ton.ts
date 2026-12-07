import { parseAmount } from '../utils/amounts';

export type TonNetwork = 'mainnet' | 'testnet';
export type TonToken = 'TON' | 'USDT';

export const TON_DECIMALS = 9;
export const USDT_DECIMALS = 6;
/** Gas headroom reserved on every send: 0.01 TON. */
export const TON_GAS_RESERVE = 10_000_000n;
/** Smallest send we accept: 0.001 TON. */
export const TON_MIN_SEND = 1_000_000n;
export const TON_QUOTE_TTL_MS = 60_000;
/** signed message validity window, in seconds */
export const TON_TRANSFER_TIMEOUT = 90;

const ALLOWED_RPC_HOSTS = new Set([
  'toncenter.com',
  'testnet.toncenter.com',
  'tonapi.io',
  'testnet.tonapi.io',
]);

interface TonNetworkBase {
  name: string;
  testnet: boolean;
  rpc: string;
  explorer: string;
  usdtMaster: string | null;
}

const bases: Record<TonNetwork, TonNetworkBase> = {
  mainnet: {
    name: 'TON',
    testnet: false,
    rpc: 'https://toncenter.com/api/v2/jsonRPC',
    explorer: 'https://tonscan.org',
    usdtMaster: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs',
  },
  testnet: {
    name: 'TON Testnet',
    testnet: true,
    rpc: 'https://testnet.toncenter.com/api/v2/jsonRPC',
    explorer: 'https://testnet.tonscan.org',
    usdtMaster: null,
  },
};

export interface TonConfig extends TonNetworkBase {
  id: TonNetwork;
  apiKey: string;
  enabled: boolean;
  transfersEnabled: boolean;
  depositIndexingEnabled: boolean;
  maxSendUnits: bigint;
  confirmations: number;
}

export function isTonNetwork(value: string): value is TonNetwork {
  return Object.hasOwn(bases, value);
}

function envBigInt(name: string, fallback: number, decimals: number): bigint {
  const raw = process.env[name];
  if (!raw) return parseAmount(String(fallback), decimals);
  return parseAmount(raw, decimals);
}

function assertEndpoint(rpc: string) {
  let url: URL;
  try {
    url = new URL(rpc);
  } catch {
    throw new Error('TON_RPC_URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('TON_RPC_URL must use HTTPS');
  if (!ALLOWED_RPC_HOSTS.has(url.hostname))
    throw new Error(`TON_RPC_URL host is not allowlisted: ${url.hostname}`);
}

/**
 * Resolve a TON network. Throws instead of degrading to a public, keyless
 * endpoint: an enabled network without credentials must fail loudly at startup.
 */
export function getTonConfig(network: string): TonConfig {
  if (!isTonNetwork(network)) throw new Error('Unsupported TON network');
  const base = bases[network];
  const master = process.env.TON_ENABLED === 'true';
  const selected = (process.env.TON_NETWORK || 'mainnet').toLowerCase();
  if (selected !== 'mainnet' && selected !== 'testnet')
    throw new Error('TON_NETWORK must be mainnet or testnet');

  const enabled =
    master &&
    (network === 'mainnet'
      ? selected === 'mainnet'
      : process.env.TON_TESTNET_ENABLED === 'true');

  const rpc =
    (network === 'mainnet'
      ? process.env.TON_RPC_URL
      : process.env.TON_TESTNET_RPC_URL) || base.rpc;
  assertEndpoint(rpc);

  const apiKey =
    network === 'mainnet'
      ? process.env.TON_API_KEY || ''
      : process.env.TON_TESTNET_API_KEY || process.env.TON_API_KEY || '';

  if (enabled && !apiKey)
    throw new Error(
      `TON_${network === 'mainnet' ? 'API_KEY' : 'TESTNET_API_KEY'} is required when TON is enabled`,
    );

  return {
    ...base,
    id: network,
    rpc,
    apiKey,
    enabled,
    transfersEnabled: enabled && process.env.TON_TRANSFERS_ENABLED === 'true',
    depositIndexingEnabled:
      enabled && process.env.TON_DEPOSIT_INDEXING_ENABLED === 'true',
    maxSendUnits: envBigInt('TON_MAX_SEND_TON', 100, TON_DECIMALS),
    confirmations: Math.max(1, Number(process.env.TON_CONFIRMATIONS) || 1),
  };
}

/** Public capability feed. Never includes credentials or RPC endpoints. */
export function tonCapabilities() {
  return (Object.keys(bases) as TonNetwork[]).map(id => {
    const config = getTonConfig(id);
    return {
      id,
      name: config.name,
      testnet: config.testnet,
      enabled: config.enabled,
      transfers: config.transfersEnabled,
      merchantPayments: false,
      deposits: config.depositIndexingEnabled,
      explorer: config.explorer,
      gasMode: 'subsidized',
      tokens: [
        { symbol: 'TON' as const, decimals: TON_DECIMALS, address: null },
        ...(config.usdtMaster
          ? [
              {
                symbol: 'USDT' as const,
                decimals: USDT_DECIMALS,
                address: config.usdtMaster,
              },
            ]
          : []),
      ],
    };
  });
}
