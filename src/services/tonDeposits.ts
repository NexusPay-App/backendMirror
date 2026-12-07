import { randomUUID } from 'node:crypto';
import { Address, type Cell } from '@ton/core';
import { getTonConfig, TON_DECIMALS, type TonNetwork } from '../config/ton';
import { formatAmount } from '../utils/amounts';
import { TonAccount } from '../models/tonAccount';
import { TonCursor } from '../models/tonCursor';
import { TonTransfer } from '../models/tonTransfer';
import { invalidateUserTransactionHistory } from '../utils/txHistoryCache';
import { Business } from '../models/businessModel';
import { getTonClient } from './tonRpc';

const LEASE_MS = 5 * 60_000;

function envInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Read a plain-text comment from a message body, if it is one. */
function readComment(body?: Cell): string | undefined {
  if (!body) return undefined;
  try {
    const slice = body.beginParse();
    if (slice.remainingBits < 32) return undefined;
    if (slice.loadUint(32) !== 0) return undefined;
    return slice
      .loadStringTail()
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .slice(0, 120);
  } catch {
    return undefined;
  }
}

async function acquireLease(key: string): Promise<string | null> {
  const lease = randomUUID();
  try {
    const doc = await TonCursor.findOneAndUpdate(
      {
        _id: key,
        $or: [{ leaseUntil: { $lte: new Date() } }, { leaseUntil: { $exists: false } }],
      },
      { $set: { lease, leaseUntil: new Date(Date.now() + LEASE_MS) } },
      { upsert: true, returnDocument: 'after' },
    );
    return doc ? lease : null;
  } catch (error: any) {
    if (error?.code === 11000) return null;
    throw error;
  }
}

async function releaseLease(key: string, lease: string) {
  await TonCursor.updateOne({ _id: key, lease }, { $unset: { lease: 1, leaseUntil: 1 } });
}

interface Watched {
  userId: unknown;
  merchantId?: string;
}

async function watchedAccounts(network: TonNetwork): Promise<Map<string, Watched>> {
  const accounts = await TonAccount.find({ network });
  const businessIds = accounts
    .filter(account => account.ownerType === 'business')
    .map(account => account.ownerId);
  const businesses = businessIds.length
    ? await Business.find({ _id: { $in: businessIds } })
    : [];
  const byId = new Map(businesses.map(business => [String(business._id), business]));
  const map = new Map<string, Watched>();
  for (const account of accounts) {
    if (account.ownerType === 'business') {
      const business: any = byId.get(String(account.ownerId));
      if (!business?.userId) continue; // never guess a beneficiary
      map.set(account.address, { userId: business.userId, merchantId: business.merchantId });
    } else {
      map.set(account.address, { userId: account.ownerId });
    }
  }
  return map;
}

async function scanAddress(
  network: TonNetwork,
  address: string,
  watched: Watched,
): Promise<number> {
  const key = `ton:deposit:${network}:${address}`;
  const lease = await acquireLease(key);
  if (!lease) return 0;
  let recorded = 0;
  try {
    const client = getTonClient(network);
    const parsed = Address.parseRaw(address);
    const transactions = await client.getTransactions(parsed, { limit: 20 });
    let newest = 0n;
    for (const tx of transactions) {
      if (tx.lt > newest) newest = tx.lt;
      const info = tx.inMessage?.info;
      if (!info || info.type !== 'internal') continue;
      if (info.bounced) continue;
      if (!info.dest || info.dest.toRawString() !== address) continue;
      const units = info.value.coins;
      if (units <= 0n) continue;

      const transactionHash = tx.hash().toString('hex');
      const depositKey = `deposit:${network}:${transactionHash}:${tx.lt.toString()}`;
      try {
        await TonTransfer.create({
          userId: watched.userId,
          idempotencyKey: depositKey,
          depositKey,
          fingerprint: depositKey,
          network,
          direction: 'incoming',
          sender: info.src?.toRawString() || 'unknown',
          recipient: address,
          token: 'TON',
          amount: formatAmount(units, TON_DECIMALS),
          amountUnits: units.toString(),
          memo: readComment(tx.inMessage?.body),
          merchantId: watched.merchantId,
          transactionHash,
          lt: tx.lt.toString(),
          status: 'confirmed',
        });
        recorded++;
        await invalidateUserTransactionHistory(watched.userId);
      } catch (error: any) {
        if (error?.code !== 11000) throw error;
      }
    }
    await TonCursor.updateOne(
      { _id: key },
      { $max: { lt: newest.toString() }, $set: { updatedAt: new Date() } },
      { upsert: true },
    ).catch(() => {});
  } finally {
    await releaseLease(key, lease);
  }
  return recorded;
}

/**
 * Index recent incoming TON transfers for a bounded batch of accounts.
 * Only confirmed transactions are returned by the node, so a credit always
 * reflects an included message; bounced messages are never credited.
 */
export async function scanTonDeposits() {
  const results: { network: TonNetwork; scanned: number; recorded: number }[] = [];
  const batch = envInt('TON_DEPOSIT_BATCH', 50);
  for (const network of ['mainnet', 'testnet'] as TonNetwork[]) {
    const config = getTonConfig(network);
    if (!config.enabled || !config.depositIndexingEnabled) continue;
    const addresses = await TonAccount.find({ network })
      .sort({ updatedAt: 1 })
      .limit(batch)
      .select('address');
    const watched = await watchedAccounts(network);
    let recorded = 0;
    const concurrency = 5;
    for (let index = 0; index < addresses.length; index += concurrency) {
      const slice = addresses.slice(index, index + concurrency);
      const counts = await Promise.all(
        slice.map(account => {
          const owner = watched.get(account.address);
          return owner ? scanAddress(network, account.address, owner) : 0;
        }),
      );
      recorded += counts.reduce((sum, count) => sum + count, 0);
    }
    results.push({ network, scanned: addresses.length, recorded });
  }
  return results;
}
