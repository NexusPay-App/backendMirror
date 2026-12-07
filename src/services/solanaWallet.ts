import { formatAmount } from '../utils/amounts';
import { getSolanaConfig, SOLANA_DECIMALS, type SolanaNetwork } from '../config/solana';
import { solanaAssets, type ChainAsset } from '../config/chainAssets';
import { NonEvmAccount } from '../models/nonEvmAccount';
import { ChainPaymentError } from './chainErrors';
import { solanaRpc } from './solanaRpc';
import { withWalletKey } from './walletKey';

export interface SolanaAccountSummary {
  chain: 'solana';
  network: SolanaNetwork;
  address: string;
  addressFriendly: string;
  publicKey: string;
  active: boolean;
}

function summary(
  record: { address: string; publicKey: string; active?: boolean },
  network: SolanaNetwork,
): SolanaAccountSummary {
  return {
    chain: 'solana',
    network,
    address: record.address,
    addressFriendly: record.address,
    publicKey: record.publicKey,
    active: !!record.active,
  };
}

/**
 * Pure derivation — the exact address `resolveSolanaAccount` would persist,
 * without touching Mongo. Loaded on demand: the Solana SDK pulls an ESM-only
 * dependency that must not be evaluated at module import (API boot, tests).
 */
export async function deriveSolanaAccount(
  privateKey: string,
  ownerId: string,
): Promise<{ address: string; publicKey: string }> {
  const { PublicKey } = await import('@solana/web3.js');
  return withWalletKey(privateKey, ownerId, key => ({
    address: new PublicKey(key.publicKey).toBase58(),
    publicKey: key.publicKey.toString('hex'),
  }));
}

export async function resolveSolanaAccount(
  owner: { _id: unknown; privateKey?: string },
  network: SolanaNetwork,
  ownerType: 'user' | 'business' = 'user',
): Promise<SolanaAccountSummary> {
  const config = getSolanaConfig(network);
  if (!config.enabled)
    throw new ChainPaymentError(
      'NETWORK_UNAVAILABLE',
      'Solana is not enabled on this deployment.',
      503,
    );

  const identity = { ownerId: owner._id, ownerType, chain: 'solana' as const, network };
  const stored = await NonEvmAccount.findOne(identity);
  if (stored) return summary(stored, network);

  if (!owner.privateKey)
    throw new ChainPaymentError('ACCOUNT_UNAVAILABLE', 'Solana account is unavailable.', 503);

  const derived = await deriveSolanaAccount(owner.privateKey, String(owner._id));

  try {
    const record = await NonEvmAccount.create({ ...identity, ...derived });
    return summary(record, network);
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const record = await NonEvmAccount.findOne(identity);
    if (!record)
      throw new ChainPaymentError('ACCOUNT_UNAVAILABLE', 'Solana account is unavailable.', 503);
    return summary(record, network);
  }
}

export async function getSolanaBalanceUnits(
  config: ReturnType<typeof getSolanaConfig>,
  address: string,
): Promise<bigint> {
  const result = await solanaRpc<{ value: number }>(config, 'getBalance', [address]);
  return BigInt(result?.value || 0);
}

/** Balance of one SPL mint, summed across that mint's token accounts. */
export async function getSolanaAssetBalanceUnits(
  config: ReturnType<typeof getSolanaConfig>,
  address: string,
  asset: ChainAsset,
): Promise<bigint> {
  if (asset.kind === 'native') return getSolanaBalanceUnits(config, address);
  if (!asset.mint) return 0n;
  const result = await solanaRpc<{
    value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[];
  }>(config, 'getTokenAccountsByOwner', [
    address,
    { mint: asset.mint },
    { encoding: 'jsonParsed' },
  ]);
  return (result?.value || []).reduce(
    (total, entry) =>
      total + BigInt(entry?.account?.data?.parsed?.info?.tokenAmount?.amount || '0'),
    0n,
  );
}

export async function getSolanaBalances(network: SolanaNetwork, address: string) {
  const config = getSolanaConfig(network);
  const assets = solanaAssets(network);
  const units = await getSolanaBalanceUnits(config, address);
  const balances = await Promise.all(
    assets.map(async asset => {
      const assetUnits =
        asset.kind === 'native'
          ? units
          : await getSolanaAssetBalanceUnits(config, address, asset).catch(() => 0n);
      return {
        symbol: asset.symbol,
        decimals: asset.decimals,
        balance: formatAmount(assetUnits, asset.decimals),
        balanceUnits: assetUnits.toString(),
      };
    }),
  );
  if (units > 0n)
    await NonEvmAccount.updateOne(
      { chain: 'solana', network, address },
      { $set: { active: true } },
    ).catch(() => {});
  return {
    chain: 'solana' as const,
    network,
    address,
    addressFriendly: address,
    deployed: units > 0n,
    balances,
    lastUpdated: new Date().toISOString(),
  };
}
