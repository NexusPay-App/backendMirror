import type { EarnAsset, EarnChain, EarnProtocol } from './types';

/**
 * Independent record of what was verified, and when.
 *
 * This is intentionally duplicated from `vaultRegistry.ts`. The registry test
 * compares the two: if a vault address (or its source/verification date) changes
 * in the registry but not here, the suite fails. Updating an entry therefore
 * requires an actual re-verification against the protocol's official source.
 */
export interface VerifiedAddressRecord {
  chain: EarnChain;
  protocol: EarnProtocol;
  asset: EarnAsset;
  address: string;
  sourceUrl: string;
  verifiedAt: string;
}

export const VERIFIED_ADDRESS_MANIFEST: Readonly<Record<string, VerifiedAddressRecord>> = Object.freeze({
  'aave-v3-ethereum-usdc': {
    chain: 'ethereum',
    protocol: 'aave-v3',
    asset: 'USDC',
    address: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
    sourceUrl: 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/ethereum-mainnet',
    verifiedAt: '2026-12-04',
  },
  'aave-v3-ethereum-usdt': {
    chain: 'ethereum',
    protocol: 'aave-v3',
    asset: 'USDT',
    address: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
    sourceUrl: 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/ethereum-mainnet',
    verifiedAt: '2026-12-04',
  },
  'aave-v3-base-usdc': {
    chain: 'base',
    protocol: 'aave-v3',
    asset: 'USDC',
    address: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
    sourceUrl: 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/base',
    verifiedAt: '2026-12-04',
  },
  'aave-v3-arbitrum-usdc': {
    chain: 'arbitrum',
    protocol: 'aave-v3',
    asset: 'USDC',
    address: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
    sourceUrl: 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/arbitrum',
    verifiedAt: '2026-12-04',
  },
  'aave-v3-arbitrum-usdt': {
    chain: 'arbitrum',
    protocol: 'aave-v3',
    asset: 'USDT',
    address: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
    sourceUrl: 'https://docs.aave.com/developers/deployed-contracts/v3-mainnet/arbitrum',
    verifiedAt: '2026-12-04',
  },
  'morpho-base-gauntlet-usdc-prime': {
    chain: 'base',
    protocol: 'morpho',
    asset: 'USDC',
    address: '0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61',
    sourceUrl: 'https://app.morpho.org/base/vault/0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61',
    verifiedAt: '2026-12-04',
  },
  'morpho-ethereum-gauntlet-usdc-prime': {
    chain: 'ethereum',
    protocol: 'morpho',
    asset: 'USDC',
    address: '0xdd0f28e19C1780eb6396170735D45153D261490d',
    sourceUrl: 'https://app.morpho.org/ethereum/vault/0xdd0f28e19C1780eb6396170735D45153D261490d',
    verifiedAt: '2026-12-04',
  },
  'jupiter-lend-solana-usdc': {
    chain: 'solana',
    protocol: 'jupiter-lend',
    asset: 'USDC',
    address: '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D',
    sourceUrl: 'https://developers.jup.ag/docs/lend/earn/api',
    verifiedAt: '2026-12-04',
  },
  'jupiter-lend-solana-usdt': {
    chain: 'solana',
    protocol: 'jupiter-lend',
    asset: 'USDT',
    address: 'Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A',
    sourceUrl: 'https://developers.jup.ag/docs/lend/earn/api',
    verifiedAt: '2026-12-04',
  },
  'arc-erc4626-arc-usdc': {
    chain: 'arc',
    protocol: 'arc-erc4626',
    asset: 'USDC',
    address: '0x8e357432cc12ff425c36432f312968aeb16112af',
    sourceUrl: 'https://docs.arc.io/app-kit/earn',
    verifiedAt: '2026-12-04',
  },
  'arc-erc4626-arc-eurc': {
    chain: 'arc',
    protocol: 'arc-erc4626',
    asset: 'EURC',
    address: '0x389abdf4355e0cf4f19298179991705a98f21c18',
    sourceUrl: 'https://docs.arc.io/app-kit/earn',
    verifiedAt: '2026-12-04',
  },
  'blend-v2-stellar-fixed-usdc': {
    chain: 'stellar',
    protocol: 'blend-v2',
    asset: 'USDC',
    address: 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD',
    sourceUrl: 'https://docs.blend.capital/mainnet-deployments',
    verifiedAt: '2026-12-04',
  },
});
