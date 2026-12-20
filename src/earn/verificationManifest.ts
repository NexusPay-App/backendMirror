import type { EarnAsset, EarnChain, EarnProtocol } from './types';

export interface VerifiedAddressRecord {
  chain: EarnChain;
  protocol: EarnProtocol;
  asset: EarnAsset;
  address: string;
  sourceUrl: string;
  verifiedAt: string;
}

export const VERIFIED_ADDRESS_MANIFEST: Readonly<Record<string, VerifiedAddressRecord>> = Object.freeze({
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
  'jupiter-lend-solana-usdc': {
    chain: 'solana',
    protocol: 'jupiter-lend',
    asset: 'USDC',
    address: '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D',
    sourceUrl: 'https://developers.jup.ag/docs/lend/earn/api',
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
