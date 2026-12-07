import { createPublicClient, defineChain, http, type Address, type PublicClient } from 'viem';
import { arbitrum, base, mainnet } from 'viem/chains';
import { tokenConfigs } from '../config/tokens';
import { User } from '../models/models';
import type { EarnAsset, EarnChain } from './types';

/**
 * Shared EVM plumbing for the Earn adapters. Reads use public RPC endpoints and
 * never need credentials; a paid endpoint can be supplied per chain with
 * `ETHEREUM_RPC_URL`, `BASE_RPC_URL`, `ARBITRUM_RPC_URL` and `ARC_RPC_URL`.
 */

export const arcChain = defineChain({
  id: 5042,
  name: 'Arc',
  nativeCurrency: { name: 'USD Coin', symbol: 'USDC', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.mainnet.arc.io'] } },
  blockExplorers: { default: { name: 'ArcScan', url: 'https://explorer.arc.io' } },
});

const EVM_CHAINS: Partial<Record<EarnChain, any>> = {
  ethereum: mainnet,
  base,
  arbitrum,
  arc: arcChain,
};

const RPC_ENV: Partial<Record<EarnChain, string>> = {
  ethereum: 'ETHEREUM_RPC_URL',
  base: 'BASE_RPC_URL',
  arbitrum: 'ARBITRUM_RPC_URL',
  arc: 'ARC_RPC_URL',
};

const EXPLORERS: Partial<Record<EarnChain, string>> = {
  ethereum: 'https://etherscan.io',
  base: 'https://basescan.org',
  arbitrum: 'https://arbiscan.io',
  arc: 'https://explorer.arc.io',
};

const clients = new Map<EarnChain, PublicClient>();

export function isEvmChain(chain: EarnChain): boolean {
  return Boolean(EVM_CHAINS[chain]);
}

export function evmChainDefinition(chain: EarnChain) {
  const definition = EVM_CHAINS[chain];
  if (!definition) throw new Error(`${chain} is not an EVM chain`);
  return definition;
}

/**
 * RPC endpoint for a chain. Earn never falls back to a bundled public endpoint:
 * a missing variable is an operator error, not something to paper over.
 */
export function evmRpcUrl(chain: EarnChain): string {
  const name = RPC_ENV[chain];
  if (!name) throw new Error(`${chain} is not an EVM chain`);
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set; ${chain} RPC reads are unavailable`);
  return value;
}

export function evmClient(chain: EarnChain): PublicClient {
  const existing = clients.get(chain);
  if (existing) return existing;
  const definition = evmChainDefinition(chain);
  const client = createPublicClient({ chain: definition, transport: http(evmRpcUrl(chain)) }) as PublicClient;
  clients.set(chain, client);
  return client;
}

export function evmExplorerTx(chain: EarnChain, hash: string): string {
  return `${EXPLORERS[chain] || 'https://etherscan.io'}/tx/${hash}`;
}

/**
 * Earn-only assets that are not part of the payments token table.
 *
 * The payments `TokenSymbol` union is deliberately untouched. EURC on Arc was
 * verified on chain: the Galaxy EURC vault's `asset()` returns this contract and
 * it reports 6 decimals.
 */
const EARN_ONLY_TOKENS: Partial<
  Record<EarnChain, Partial<Record<EarnAsset, { address: Address; decimals: number }>>>
> = {
  arc: {
    EURC: { address: '0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1', decimals: 6 },
  },
};

/** Six decimals for every Earn stablecoin; tokenConfigs is the source of truth. */
export function stablecoinAddress(chain: EarnChain, asset: EarnAsset): Address {
  const entry = (tokenConfigs as Record<string, Record<string, { address: string } | undefined>>)[chain]?.[asset];
  if (entry && /^0x[0-9a-fA-F]{40}$/.test(entry.address)) return entry.address as Address;
  const extra = EARN_ONLY_TOKENS[chain]?.[asset];
  if (extra) return extra.address;
  throw new Error(`${asset} is not configured on ${chain}`);
}

export function stablecoinDecimals(chain: EarnChain, asset: EarnAsset): number {
  const entry = (tokenConfigs as Record<string, Record<string, { decimals?: number } | undefined>>)[chain]?.[asset];
  return entry?.decimals ?? EARN_ONLY_TOKENS[chain]?.[asset]?.decimals ?? 6;
}

/** The stored smart-wallet address that holds user funds on EVM chains. */
export async function userEvmAddress(userId: string): Promise<Address> {
  const user = await User.findById(userId).select('walletAddress').lean<{ walletAddress?: string }>();
  if (!user?.walletAddress || !/^0x[0-9a-fA-F]{40}$/.test(user.walletAddress)) {
    throw new Error('This account has no EVM wallet yet');
  }
  return user.walletAddress as Address;
}

/** Utility: decimal string → bigint at `decimals`, rejecting junk input. */
export function toUnits(amount: string, decimals: number): bigint {
  const trimmed = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) throw new Error('Enter a valid amount');
  const [whole, fraction = ''] = trimmed.split('.');
  if (fraction.length > decimals) throw new Error(`At most ${decimals} decimal places are supported`);
  return BigInt(whole + fraction.padEnd(decimals, '0'));
}

export function fromUnits(units: bigint, decimals: number): string {
  const negative = units < 0n;
  const value = negative ? -units : units;
  const divisor = 10n ** BigInt(decimals);
  const whole = value / divisor;
  const fraction = (value % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** USD value of a stablecoin amount. Earn never invents a price for these. */
export function stablecoinUsd(units: bigint, decimals: number): number {
  return Number(fromUnits(units, decimals));
}
