import type { EarnAsset, EarnChain, EarnProtocol } from './types';

const VERIFIED_AT = '2026-12-04';

const AAVE_ETHEREUM = 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/ethereum-mainnet';
const AAVE_BASE = 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/base';
const AAVE_ARBITRUM = 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/arbitrum';
const BLEND_DEPLOYMENTS = 'https://docs.blend.capital/mainnet-deployments';
const JUPITER_EARN_API = 'https://developers.jup.ag/docs/lend/earn/api';
/** Official Arc Earn Kit docs. Arc mainnet has been live since 2026-09-16. */
const ARC_EARN_DOCS = 'https://docs.arc.io/app-kit/earn';

export interface VaultVerification {
  /** Official protocol source the address was read from. */
  sourceUrl: string;
  /** ISO date of the last manual re-verification. */
  verifiedAt: string;
  notes?: string;
}

/**
 * A vault/pool allowed to receive user funds.
 *
 * Only entries here can be used at runtime; adapters call
 * `assertAllowedVault` before building any transaction. For Aave the address is
 * the Pool contract and the asset selects the reserve.
 */
export interface VaultRegistryEntry {
  id: string;
  chain: EarnChain;
  protocol: EarnProtocol;
  protocolName: string;
  name: string;
  asset: EarnAsset;
  vaultAddress: string;
  curator?: string;
  /** Conservative beta deposit cap, in whole asset units. Ops sets the final value. */
  depositCap: number;
  verification: VaultVerification;
}

export const VERIFIED_VAULTS: readonly VaultRegistryEntry[] = Object.freeze([
  {
    id: 'aave-v3-ethereum-usdc',
    chain: 'ethereum',
    protocol: 'aave-v3',
    protocolName: 'Aave V3',
    name: 'Aave V3 USDC',
    asset: 'USDC',
    vaultAddress: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
    depositCap: 10_000,
    verification: { sourceUrl: AAVE_ETHEREUM, verifiedAt: VERIFIED_AT },
  },
  {
    id: 'aave-v3-ethereum-usdt',
    chain: 'ethereum',
    protocol: 'aave-v3',
    protocolName: 'Aave V3',
    name: 'Aave V3 USDT',
    asset: 'USDT',
    vaultAddress: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
    depositCap: 10_000,
    verification: { sourceUrl: AAVE_ETHEREUM, verifiedAt: VERIFIED_AT },
  },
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
    id: 'aave-v3-arbitrum-usdt',
    chain: 'arbitrum',
    protocol: 'aave-v3',
    protocolName: 'Aave V3',
    name: 'Aave V3 USDT',
    asset: 'USDT',
    vaultAddress: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
    depositCap: 10_000,
    verification: { sourceUrl: AAVE_ARBITRUM, verifiedAt: VERIFIED_AT },
  },
  {
    id: 'morpho-base-gauntlet-usdc-prime',
    chain: 'base',
    protocol: 'morpho',
    protocolName: 'Morpho',
    name: 'Gauntlet USDC Prime',
    asset: 'USDC',
    vaultAddress: '0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61',
    curator: 'Gauntlet',
    depositCap: 5_000,
    verification: {
      sourceUrl: 'https://app.morpho.org/base/vault/0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61',
      verifiedAt: VERIFIED_AT,
    },
  },
  {
    id: 'morpho-ethereum-gauntlet-usdc-prime',
    chain: 'ethereum',
    protocol: 'morpho',
    protocolName: 'Morpho',
    name: 'Gauntlet USDC Prime',
    asset: 'USDC',
    vaultAddress: '0xdd0f28e19C1780eb6396170735D45153D261490d',
    curator: 'Gauntlet',
    depositCap: 5_000,
    verification: {
      sourceUrl: 'https://app.morpho.org/ethereum/vault/0xdd0f28e19C1780eb6396170735D45153D261490d',
      verifiedAt: VERIFIED_AT,
    },
  },
  {
    // The jlToken mint is the vault identity returned by Jupiter's Earn API;
    // the underlying USDC mint is resolved from the same response at read time.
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
    id: 'jupiter-lend-solana-usdt',
    chain: 'solana',
    protocol: 'jupiter-lend',
    protocolName: 'Jupiter Lend',
    name: 'Jupiter Lend USDT',
    asset: 'USDT',
    vaultAddress: 'Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A',
    depositCap: 10_000,
    verification: {
      sourceUrl: JUPITER_EARN_API,
      verifiedAt: VERIFIED_AT,
      notes: 'jlUSDT lending token, verified against api.jup.ag/lend/v1/earn/tokens.',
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
    // Smaller TVL than the EVM venues, so it gets the tightest beta cap.
    depositCap: 2_500,
    verification: {
      sourceUrl: BLEND_DEPLOYMENTS,
      verifiedAt: VERIFIED_AT,
      notes:
        'Fixed V2 pool. Borrowing is currently suspended (pool on-ice) while supply/withdraw remain enabled; re-check status before enabling deposits.',
    },
  },
  {
    // Verified 2026-12-04: listed on Arc by Circle's Earn programme (protocol
    // MORPHO), Arc mainnet confirmed live, and an on-chain read shows an
    // ERC-4626 vault whose asset() is Arc USDC (0x3600…0000) with a rising
    // convertToAssets(). Earn reads it from the contract, with no SDK.
    id: 'arc-erc4626-arc-usdc',
    chain: 'arc',
    protocol: 'arc-erc4626',
    protocolName: 'Arc Earn',
    name: 'Galaxy USDC',
    asset: 'USDC',
    vaultAddress: '0x8e357432cc12ff425c36432f312968aeb16112af',
    curator: 'Galaxy Digital',
    depositCap: 5_000,
    verification: {
      sourceUrl: ARC_EARN_DOCS,
      verifiedAt: VERIFIED_AT,
      notes:
        'ERC-4626 confirmed on chain (asset() = Arc USDC). Deposit availability is read from maxDeposit(); no APY is published on chain.',
    },
  },
  {
    id: 'arc-erc4626-arc-eurc',
    chain: 'arc',
    protocol: 'arc-erc4626',
    protocolName: 'Arc Earn',
    name: 'Galaxy EURC',
    asset: 'EURC',
    vaultAddress: '0x389abdf4355e0cf4f19298179991705a98f21c18',
    curator: 'Galaxy Digital',
    depositCap: 2_500,
    verification: {
      sourceUrl: ARC_EARN_DOCS,
      verifiedAt: VERIFIED_AT,
      notes:
        'ERC-4626 confirmed on chain (asset() = Arc EURC 0xbEf5…21c1). Deposit availability is read from maxDeposit(); no APY is published on chain.',
    },
  },
]);
