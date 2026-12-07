import { getStellarConfig, type StellarNetwork } from '../config/stellar';
import { getSolanaConfig, type SolanaNetwork } from '../config/solana';
import { tonCapabilities } from '../config/ton';
import { publicAssets, type PublicChainAsset } from '../config/chainAssets';
import type { ChainId } from './chainErrors';

export type ChainNetwork = 'mainnet' | 'testnet';

export interface ChainCapability {
  chain: ChainId | 'ton';
  id: ChainNetwork;
  name: string;
  testnet: boolean;
  enabled: boolean;
  transfers: boolean;
  explorer: string;
  tokenSymbol: string;
  decimals: number;
  /** Amount kept back for fees/reserves, as a decimal string. */
  reserve: string;
  /** Typical network fee, as a decimal string in the chain's native coin. */
  fee?: string;
  minSend: string;
  gasMode: string;
  /** Native coin plus every configured token on this network. */
  assets: PublicChainAsset[];
}

export function isChainId(value: string): value is ChainId {
  return value === 'stellar' || value === 'solana';
}

export function isChainNetwork(value: string): value is ChainNetwork {
  return value === 'mainnet' || value === 'testnet';
}

/**
 * One capability feed for every non-EVM chain, so the client renders a single
 * wallet across TON, Stellar and Solana. Never includes credentials or RPC URLs.
 */
export function chainCapabilities(): ChainCapability[] {
  const ton: ChainCapability[] = tonCapabilities().map(item => ({
    chain: 'ton',
    id: item.id as ChainNetwork,
    name: item.name,
    testnet: item.testnet,
    enabled: item.enabled,
    transfers: item.transfers,
    explorer: item.explorer,
    tokenSymbol: 'TON',
    decimals: item.tokens[0]?.decimals ?? 9,
    reserve: '0.01',
    minSend: '0.001',
    gasMode: item.gasMode,
    assets: item.tokens.map(token => ({
      symbol: token.symbol,
      name: token.symbol === 'TON' ? 'Toncoin' : 'Tether USD (TON)',
      kind: token.symbol === 'TON' ? ('native' as const) : ('jetton' as const),
      decimals: token.decimals,
      transferable: item.transfers && token.symbol === 'TON',
    })),
  }));

  const stellar: ChainCapability[] = (['mainnet', 'testnet'] as StellarNetwork[]).map(network => {
    const config = getStellarConfig(network);
    return {
      chain: 'stellar',
      id: network,
      name: config.name,
      testnet: config.testnet,
      enabled: config.enabled,
      transfers: config.transfersEnabled,
      explorer: config.explorer,
      tokenSymbol: 'XLM',
      decimals: 7,
      reserve: '1',
      fee: '0.0001',
      minSend: '0.0000001',
      gasMode: 'subsidized',
      assets: publicAssets('stellar', network, config.transfersEnabled),
    };
  });

  const solana: ChainCapability[] = (['mainnet', 'testnet'] as SolanaNetwork[]).map(network => {
    const config = getSolanaConfig(network);
    return {
      chain: 'solana',
      id: network,
      name: config.name,
      testnet: config.testnet,
      enabled: config.enabled,
      transfers: config.transfersEnabled,
      explorer: config.explorer,
      tokenSymbol: 'SOL',
      decimals: 9,
      reserve: '0.001',
      fee: '0.000005',
      minSend: '0.000000001',
      gasMode: 'subsidized',
      assets: publicAssets('solana', network, config.transfersEnabled),
    };
  });

  return [...ton, ...stellar, ...solana];
}
