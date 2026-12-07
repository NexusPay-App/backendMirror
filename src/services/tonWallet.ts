import { WalletContractV4 } from '@ton/ton';
import { Address } from '@ton/core';
import { formatAmount } from '../utils/amounts';
import { getTonConfig, TON_DECIMALS, type TonNetwork } from '../config/ton';
import { TonAccount } from '../models/tonAccount';
import { getTonClient } from './tonRpc';
import { withTonKey } from './tonSigner';
import { TonPaymentError } from './tonErrors';
import { formatTonAddress } from './tonAddress';

export interface TonAccountSummary {
  network: TonNetwork;
  address: string;
  addressFriendly: string;
  publicKey: string;
  walletVersion: string;
  gasMode: 'subsidized';
}

function summary(
  record: { address: string; publicKey: string; walletVersion: string },
  network: TonNetwork,
): TonAccountSummary {
  return {
    network,
    address: record.address,
    addressFriendly: formatTonAddress(record.address, network, { bounceable: false }),
    publicKey: record.publicKey,
    walletVersion: record.walletVersion,
    gasMode: 'subsidized',
  };
}

/**
 * Pure derivation — the exact address `resolveTonAccount` would persist for
 * this owner, without touching Mongo. Used by the gift escrow path, which
 * needs the address before any transfer row exists.
 */
export async function deriveTonAccount(
  privateKey: string,
  ownerId: string,
): Promise<{ address: string; publicKey: string }> {
  return withTonKey(privateKey, ownerId, key => {
    const wallet = WalletContractV4.create({ workchain: 0, publicKey: key.publicKey });
    return {
      address: wallet.address.toRawString(),
      publicKey: key.publicKey.toString('hex'),
    };
  });
}

/**
 * Resolve (or deterministically derive) the owner's TON account. The address is
 * cached in Mongo; a stored record is never silently replaced with a different
 * one, because that would strand funds.
 */
export async function resolveTonAccount(
  owner: { _id: unknown; privateKey?: string },
  network: TonNetwork,
  ownerType: 'user' | 'business' = 'user',
): Promise<TonAccountSummary> {
  const config = getTonConfig(network);
  if (!config.enabled)
    throw new TonPaymentError('NETWORK_UNAVAILABLE', 'TON is not enabled on this deployment.', 503);

  const identity = { ownerId: owner._id, ownerType, network };
  const stored = await TonAccount.findOne(identity);
  if (stored) return summary(stored, network);

  if (!owner.privateKey)
    throw new TonPaymentError('ACCOUNT_UNAVAILABLE', 'TON account is unavailable.', 503);

  const derived = await deriveTonAccount(owner.privateKey, String(owner._id));

  try {
    const record = await TonAccount.create({
      ...identity,
      address: derived.address,
      addressFriendly: formatTonAddress(derived.address, network, { bounceable: false }),
      publicKey: derived.publicKey,
      walletVersion: 'v4r2',
    });
    return summary(record, network);
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const record = await TonAccount.findOne(identity);
    if (!record)
      throw new TonPaymentError('ACCOUNT_UNAVAILABLE', 'TON account is unavailable.', 503);
    return summary(record, network);
  }
}

export async function getTonBalanceUnits(network: TonNetwork, address: string): Promise<bigint> {
  return getTonClient(network).getBalance(Address.parseRaw(address));
}

export async function getTonBalances(network: TonNetwork, address: string) {
  const client = getTonClient(network);
  const parsed = Address.parseRaw(address);
  const [units, state] = await Promise.all([
    client.getBalance(parsed),
    client.getContractState(parsed).catch(() => null),
  ]);
  if (state?.state === 'active')
    await TonAccount.updateOne({ address, network }, { $set: { deployed: true } }).catch(() => {});
  return {
    network,
    address,
    addressFriendly: formatTonAddress(address, network, { bounceable: false }),
    deployed: state?.state === 'active',
    balances: [
      {
        symbol: 'TON' as const,
        decimals: TON_DECIMALS,
        balance: formatAmount(units, TON_DECIMALS),
        balanceUnits: units.toString(),
      },
    ],
    lastUpdated: new Date().toISOString(),
  };
}

/** Read seqno fresh immediately before signing; never cache it. */
export async function getTonSeqno(network: TonNetwork, address: string): Promise<number> {
  const client = getTonClient(network);
  const parsed = Address.parseRaw(address);
  try {
    const result = await client.runMethod(parsed, 'seqno');
    return result.stack.readNumber();
  } catch {
    // An uninitialized wallet has seqno 0 and is deployed by the first transfer.
    const state = await client.getContractState(parsed).catch(() => null);
    if (!state || state.state === 'uninitialized') return 0;
    throw new Error('TON wallet seqno is unavailable');
  }
}
