import { isUserFundedNetwork, nativeGasSymbol } from './mainnetPayments';
import { tokenConfigs } from './tokens';
import type { Chain } from '../types/token';
export const chains: Record<Chain, { id: number; name: string; rpc: string; explorer: string }> = {
  arbitrum: { id: 42161, name: 'Arbitrum', rpc: 'https://arb1.arbitrum.io/rpc', explorer: 'https://arbiscan.io' },
  celo: { id: 42220, name: 'Celo', rpc: 'https://forno.celo.org', explorer: 'https://celoscan.io' },
    base: { id: 8453, name: 'Base', rpc: 'https://mainnet.base.org', explorer: 'https://basescan.org' },
    ethereum: { id: 1, name: 'Ethereum', rpc: 'https://ethereum-rpc.publicnode.com', explorer: 'https://etherscan.io' },
  optimism: { id: 10, name: 'Optimism', rpc: 'https://mainnet.optimism.io', explorer: 'https://optimistic.etherscan.io' },
  polygon: { id: 137, name: 'Polygon', rpc: 'https://polygon-bor-rpc.publicnode.com', explorer: 'https://polygonscan.com' },
  avalanche: { id: 43114, name: 'Avalanche', rpc: 'https://api.avax.network/ext/bc/C/rpc', explorer: 'https://snowtrace.io' },
  bnb: { id: 56, name: 'BNB Chain', rpc: 'https://bsc-dataseed.binance.org', explorer: 'https://bscscan.com' },
  scroll: { id: 534352, name: 'Scroll', rpc: 'https://rpc.scroll.io', explorer: 'https://scrollscan.com' },
  gnosis: { id: 100, name: 'Gnosis', rpc: 'https://rpc.gnosischain.com', explorer: 'https://gnosisscan.io' },
  fantom: { id: 250, name: 'Fantom', rpc: 'https://rpc.ftm.tools', explorer: 'https://ftmscan.com' },
  moonbeam: { id: 1284, name: 'Moonbeam', rpc: 'https://rpc.api.moonbeam.network', explorer: 'https://moonbeam.moonscan.io' },
  fuse: { id: 122, name: 'Fuse', rpc: 'https://rpc.fuse.io', explorer: 'https://explorer.fuse.io' },
  aurora: { id: 1313161554, name: 'Aurora', rpc: 'https://mainnet.aurora.dev', explorer: 'https://aurorascan.dev' },
  lisk: { id: 1135, name: 'Lisk', rpc: 'https://rpc.api.lisk.com', explorer: 'https://blockscout.lisk.com' },
  somnia: { id: 5031, name: 'Somnia', rpc: 'https://api.infra.mainnet.somnia.network', explorer: 'https://explorer.somnia.network' },
  // Arc (Circle's L1): gas is USDC. Kept in sync with mainnetPayments.userFundedNetworks.
  arc: { id: 5042, name: 'Arc', rpc: 'https://rpc.mainnet.arc.io', explorer: 'https://explorer.arc.io' },
};
const isSelectableToken = (t: { address: string }) =>
  t.address === 'native' || /^0x[0-9a-f]{40}$/i.test(t.address);

export const paymentChains = Object.keys(chains).filter(key =>
  Object.values(tokenConfigs[key as Chain]).some(isSelectableToken)
) as Chain[];

export function paymentCapabilities() {
  return paymentChains.map(id => ({
    id,
    name: chains[id].name,
    chainId: chains[id].id,
    testnet: false,
    // Users pay their own gas on every network.
    gasMode: 'self-funded',
    gasToken: isUserFundedNetwork(id) ? nativeGasSymbol(id) : undefined,
    explorer: chains[id].explorer,
    // Only Ethereum, Base, Arbitrum and Arc have a working bundler; every other
    // chain stays dormant (no sends, no merchant payments) until one exists.
    transfers: isUserFundedNetwork(id),
    // Include native gas tokens (ETH) so the send picker can offer them.
    tokens: Object.values(tokenConfigs[id]).filter(isSelectableToken),
  }));
}

/**
 * Fee sweeps only run on transfer-capable networks. Dormant chains must be
 * rejected before any wallet init or RPC.
 */
export const FEE_CHAINS = paymentChains.filter(isUserFundedNetwork);

/** Chain used when a fee sweep does not name one. */
export const DEFAULT_FEE_CHAIN: Chain = 'base';

export class InvalidFeeChainError extends Error {
  readonly code = 'INVALID_CHAIN';
  constructor(value?: string | null) {
    super(`Fee withdrawals are only supported on ${FEE_CHAINS.join(', ')}`);
    this.name = 'InvalidFeeChainError';
    this.value = value ?? undefined;
  }
  readonly value?: string;
}

/**
 * Case-insensitive chain name → fee-capable chain. An empty value falls back to
 * the shared default; an unknown or dormant chain returns null so HTTP callers
 * can answer 400 before any wallet work.
 */
export function resolveFeeChain(value?: string | null): Chain | null {
  const name = String(value ?? '').trim().toLowerCase() || DEFAULT_FEE_CHAIN;
  return (FEE_CHAINS as string[]).includes(name) ? (name as Chain) : null;
}

/** Throwing variant for service code that must not proceed on a dormant chain. */
export function assertFeeChain(value?: string | null): Chain {
  const chain = resolveFeeChain(value);
  if (!chain) throw new InvalidFeeChainError(value);
  return chain;
}
