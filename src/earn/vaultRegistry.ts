import type { EarnAsset, EarnChain, EarnProtocol } from './types';

const VERIFIED_AT = '2026-12-04';

const AAVE_BASE = 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/base';
const AAVE_ARBITRUM = 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/arbitrum';
const BLEND_DEPLOYMENTS = 'https://docs.blend.capital/mainnet-deployments';
const JUPITER_EARN_API = 'https://developers.jup.ag/docs/lend/earn/api';

export interface VaultVerification {
  /** Official protocol source the address was read from. */
  sourceUrl: string;
  /** ISO date of the last manual re-verification. */
  verifiedAt: string;
  notes?: string;
}

export interface VaultRegistryEntry {
  id: string;
  chain: EarnChain;
  protocol: EarnProtocol;
  protocolName: string;
  name: string;
  asset: EarnAsset;
  vaultAddress: string;
  curator?: string;
  depositCap: number;
  verification: VaultVerification;
}

export const VERIFIED_VAULTS: readonly VaultRegistryEntry[] = Object.freeze([
  {
    id: 'aave-v3-base-usdc',
    chain: 'base',
    protocol: 'aave-v3',
    protocolName: 'Aave V3',
    name: 'Aave V3 USDC',
    asset: 'USDC',
    vaultAddress: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
    depositCap: 10_000,
    verification: { sourceUrl: AAVE_BASE, verifiedAt: VERIFIED_AT },
  },
  {
    id: 'aave-v3-arbitrum-usdc',
    chain: 'arbitrum',
    protocol: 'aave-v3',
    protocolName: 'Aave V3',
    name: 'Aave V3 USDC',
    asset: 'USDC',
    vaultAddress: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
    depositCap: 10_000,
    verification: { sourceUrl: AAVE_ARBITRUM, verifiedAt: VERIFIED_AT },
  },
  {
    id: 'jupiter-lend-solana-usdc',
    chain: 'solana',
    protocol: 'jupiter-lend',
    protocolName: 'Jupiter Lend',
    name: 'Jupiter Lend USDC',
    asset: 'USDC',
    vaultAddress: '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D',
    depositCap: 10_000,
    verification: {
      sourceUrl: JUPITER_EARN_API,
      verifiedAt: VERIFIED_AT,
      notes: 'jlUSDC lending token, verified against api.jup.ag/lend/v1/earn/tokens.',
    },
  },
  {
    id: 'blend-v2-stellar-fixed-usdc',
    chain: 'stellar',
    protocol: 'blend-v2',
    protocolName: 'Blend V2',
    name: 'Blend V2 Fixed USDC',
    asset: 'USDC',
    vaultAddress: 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD',
    depositCap: 2_500,
    verification: {
      sourceUrl: BLEND_DEPLOYMENTS,
      verifiedAt: VERIFIED_AT,
      notes:
        'Fixed V2 pool. Borrowing is currently suspended (pool on-ice) while supply/withdraw remain enabled; re-check status before enabling deposits.',
    },
  },
]);