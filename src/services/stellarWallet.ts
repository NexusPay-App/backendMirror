import { StrKey } from '@stellar/stellar-sdk';
import { formatAmount, parseAmount } from '../utils/amounts';
import { getStellarConfig, STELLAR_DECIMALS, type StellarNetwork } from '../config/stellar';
import { stellarAssets, type ChainAsset } from '../config/chainAssets';
import { NonEvmAccount } from '../models/nonEvmAccount';
import { ChainPaymentError } from './chainErrors';
import { StellarRpcError, stellarFetch } from './stellarRpc';

/** Horizon answers 404 for an account that has never been funded. */
function isMissingAccount(error: unknown): boolean {
  return error instanceof StellarRpcError && error.status === 404;
}
import { withWalletKey } from './walletKey';

export interface StellarAccountSummary {
  chain: 'stellar';
  network: StellarNetwork;
  address: string;
  addressFriendly: string;
  publicKey: string;
  active: boolean;
}

function summary(
  record: { address: string; publicKey: string; active?: boolean },
  network: StellarNetwork,
): StellarAccountSummary {
  return {
    chain: 'stellar',
    network,
    address: record.address,
    addressFriendly: record.address,
    publicKey: record.publicKey,
    active: !!record.active,
  };
}

/**
 * Pure derivation — the exact address `resolveStellarAccount` would persist,
 * without touching Mongo. Used by the gift escrow path.
 */
export async function deriveStellarAccount(
  privateKey: string,
  ownerId: string,
): Promise<{ address: string; publicKey: string }> {
  return withWalletKey(privateKey, ownerId, key => ({
    address: StrKey.encodeEd25519PublicKey(key.publicKey),
    publicKey: key.publicKey.toString('hex'),
  }));
}

/**
 * Resolve the owner's Stellar account, deriving it from the shared chain key on
 * first use. A stored record is never replaced: the address is pinned.
 */
export async function resolveStellarAccount(
  owner: { _id: unknown; privateKey?: string },
  network: StellarNetwork,
  ownerType: 'user' | 'business' = 'user',
): Promise<StellarAccountSummary> {
  const config = getStellarConfig(network);
  if (!config.enabled)
    throw new ChainPaymentError(
      'NETWORK_UNAVAILABLE',
      'Stellar is not enabled on this deployment.',
      503,
    );

  const identity = { ownerId: owner._id, ownerType, chain: 'stellar' as const, network };
  const stored = await NonEvmAccount.findOne(identity);
  if (stored) return summary(stored, network);

  if (!owner.privateKey)
    throw new ChainPaymentError('ACCOUNT_UNAVAILABLE', 'Stellar account is unavailable.', 503);

  const derived = await deriveStellarAccount(owner.privateKey, String(owner._id));

  try {
    const record = await NonEvmAccount.create({ ...identity, ...derived });
    return summary(record, network);
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const record = await NonEvmAccount.findOne(identity);
    if (!record)
      throw new ChainPaymentError('ACCOUNT_UNAVAILABLE', 'Stellar account is unavailable.', 503);
    return summary(record, network);
  }
}

export async function getStellarBalanceUnits(
  config: ReturnType<typeof getStellarConfig>,
  address: string,
): Promise<bigint> {
  try {
    const { data } = await stellarFetch(config, `/accounts/${encodeURIComponent(address)}`);
    const native = (data?.balances || []).find((item: any) => item.asset_type === 'native');
    if (!native) return 0n;
    return BigInt(Math.round(Number(native.balance) * 10 ** STELLAR_DECIMALS));
  } catch (error) {
    // An unfunded account has no balance yet.
    if (isMissingAccount(error)) return 0n;
    throw error;
  }
}

/** Balance of one Stellar asset, matched by code and issuer. */
export async function getStellarAssetBalanceUnits(
  config: ReturnType<typeof getStellarConfig>,
  address: string,
  asset: ChainAsset,
): Promise<bigint> {
  if (asset.kind === 'native') return getStellarBalanceUnits(config, address);
  try {
    const { data } = await stellarFetch(config, `/accounts/${encodeURIComponent(address)}`);
    const line = (data?.balances || []).find(
      (item: any) =>
        item.asset_type !== 'native' &&
        item.asset_code === asset.code &&
        item.asset_issuer === asset.issuer,
    );
    return line ? parseAmount(String(line.balance), asset.decimals) : 0n;
  } catch (error) {
    if (isMissingAccount(error)) return 0n;
    throw error;
  }
}

export async function getStellarBalances(network: StellarNetwork, address: string) {
  const config = getStellarConfig(network);
  let lines: any[] = [];
  let active = false;
  // Retry once on transient Horizon failures so a single slow response
  // does not drop the whole Stellar balance from the wallet view.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { data } = await stellarFetch(config, `/accounts/${encodeURIComponent(address)}`);
      lines = data?.balances || [];
      active = true;
      break;
    } catch (error) {
      if (isMissingAccount(error)) break;
      if (attempt === 1) throw error;
    }
  }
  if (active)
    await NonEvmAccount.updateOne(
      { chain: 'stellar', network, address },
      { $set: { active: true } },
    ).catch(() => {});

  const balances = stellarAssets(network).map(asset => {
    const line =
      asset.kind === 'native'
        ? lines.find((item: any) => item.asset_type === 'native')
        : lines.find(
            (item: any) =>
              item.asset_type !== 'native' &&
              item.asset_code === asset.code &&
              item.asset_issuer === asset.issuer,
          );
    const units = line ? parseAmount(String(line.balance), asset.decimals) : 0n;
    return {
      symbol: asset.symbol,
      decimals: asset.decimals,
      balance: formatAmount(units, asset.decimals),
      balanceUnits: units.toString(),
    };
  });

  return {
    chain: 'stellar' as const,
    network,
    address,
    addressFriendly: address,
    deployed: active,
    balances,
    lastUpdated: new Date().toISOString(),
  };
}
