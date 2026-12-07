import { logger } from '../config/logger';
import { EarnLedgerEntry } from '../models/earnLedger';
import type { EarnAsset, EarnChain, EarnProtocol } from './types';

/**
 * Ledger primitives for Earn.
 *
 * The intent row is written before signing. A retried request with the same
 * idempotency key returns the existing row; a different request under the same
 * key is rejected instead of being silently accepted.
 */

export class EarnLedgerError extends Error {
  constructor(
    readonly code: 'IDEMPOTENCY_CONFLICT' | 'LEDGER_WRITE_FAILED',
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = 'EarnLedgerError';
  }
}

export interface IntentInput {
  userId: string;
  vaultId: string;
  chain: EarnChain;
  protocol: EarnProtocol;
  asset: EarnAsset;
  type: 'deposit' | 'withdraw';
  idempotencyKey: string;
  amount: string;
  amountUnits: string;
  apy?: number;
  explorerUrl?: string;
  metadata?: Record<string, unknown>;
}

function fingerprint(input: IntentInput): string {
  return [input.vaultId, input.type, input.amount].join('|');
}

export async function findByIdempotencyKey(userId: string, idempotencyKey: string) {
  return EarnLedgerEntry.findOne({ userId, idempotencyKey });
}

/** Creates the pending row, or returns the one already created for this key. */
export async function beginIntent(input: IntentInput) {
  const existing = await findByIdempotencyKey(input.userId, input.idempotencyKey);
  if (existing) {
    const recorded = fingerprint({
      ...input,
      vaultId: existing.vaultId,
      type: existing.type as 'deposit' | 'withdraw',
      amount: existing.amount || '',
    });
    if (recorded !== fingerprint(input)) {
      throw new EarnLedgerError(
        'IDEMPOTENCY_CONFLICT',
        'That idempotency key was already used for a different Earn request.',
      );
    }
    return { entry: existing, replayed: true };
  }
  try {
    const entry = await EarnLedgerEntry.create({
      ...input,
      status: 'pending',
      metadata: { ...input.metadata, fingerprint: fingerprint(input) },
    });
    return { entry, replayed: false };
  } catch (error: any) {
    if (error?.code === 11000) {
      const entry = await findByIdempotencyKey(input.userId, input.idempotencyKey);
      if (entry) return { entry, replayed: true };
    }
    throw new EarnLedgerError('LEDGER_WRITE_FAILED', 'The Earn ledger is unavailable.', 503);
  }
}

export async function markSubmitted(entryId: string, transactionHash: string, explorerUrl?: string) {
  return EarnLedgerEntry.findOneAndUpdate(
    { _id: entryId },
    { $set: { status: 'submitted', transactionHash, explorerUrl } },
    { new: true },
  );
}

export async function markConfirmed(entryId: string, values: { shares?: string; explorerUrl?: string } = {}) {
  return EarnLedgerEntry.findOneAndUpdate(
    { _id: entryId },
    {
      $set: {
        status: 'confirmed',
        reconciledAt: new Date(),
        ...(values.shares ? { shares: values.shares } : {}),
        ...(values.explorerUrl ? { explorerUrl: values.explorerUrl } : {}),
      },
    },
    { new: true },
  );
}

export async function markFailed(entryId: string, code: string, reason: string) {
  return EarnLedgerEntry.findOneAndUpdate(
    { _id: entryId },
    {
      $set: {
        status: 'failed',
        failureCode: code,
        failureReason: reason.slice(0, 300),
        reconciledAt: new Date(),
      },
    },
    { new: true },
  );
}

export async function markForReview(entryId: string, reason: string) {
  return EarnLedgerEntry.findOneAndUpdate(
    { _id: entryId },
    { $set: { status: 'review', failureReason: reason.slice(0, 300) } },
    { new: true },
  );
}

/** Rows that were signed/submitted but never reached a terminal state. */
export async function pendingReconciliation(limit = 25) {
  return EarnLedgerEntry.find({ status: { $in: ['pending', 'submitted'] } })
    .sort({ createdAt: 1 })
    .limit(limit);
}

export async function userPositionLedger(userId: string) {
  const rows = await EarnLedgerEntry.find({
    userId,
    type: { $in: ['deposit', 'withdraw'] },
    status: { $in: ['pending', 'submitted', 'confirmed'] },
  })
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();
  return rows;
}

export interface ExposureSummary {
  /** Net principal per vault, in USD (deposits minus confirmed withdrawals). */
  byVault: Map<string, number>;
  byProtocol: Map<string, number>;
  userId: string;
}

/** Net principal the user has put in, used for caps and yield calculations. */
export async function principalExposure(userId: string): Promise<ExposureSummary> {
  const rows = await EarnLedgerEntry.find({
    userId,
    type: { $in: ['deposit', 'withdraw'] },
    status: { $in: ['pending', 'submitted', 'confirmed'] },
  })
    .select('vaultId protocol type amount status')
    .lean<{ vaultId: string; protocol: string; type: string; amount?: string; status: string }[]>();

  const byVault = new Map<string, number>();
  const byProtocol = new Map<string, number>();
  for (const row of rows) {
    // Pending intents are reserved against caps so two parallel requests cannot
    // both slip under a limit.
    const amount = Number(row.amount || 0);
    if (!Number.isFinite(amount)) continue;
    const signed = row.type === 'withdraw' ? -amount : amount;
    byVault.set(row.vaultId, (byVault.get(row.vaultId) || 0) + signed);
    byProtocol.set(row.protocol, (byProtocol.get(row.protocol) || 0) + signed);
  }
  return { byVault, byProtocol, userId };
}

/**
 * Writes one yield row per user/vault/day. The net principal is recomputed from
 * the ledger, so the row is a snapshot and never double-counts a retry.
 */
export async function recordYieldSnapshot(input: {
  userId: string;
  vaultId: string;
  chain: EarnChain;
  protocol: EarnProtocol;
  asset: EarnAsset;
  assets: number;
  principal: number;
  /** `null` when the vault publishes no readable rate (e.g. plain ERC-4626). */
  apy: number | null;
}) {
  const accrued = Math.max(0, input.assets - input.principal);
  if (accrued <= 0.005) return null;
  const day = new Date().toISOString().slice(0, 10);
  try {
    return await EarnLedgerEntry.findOneAndUpdate(
      { userId: input.userId, vaultId: input.vaultId, type: 'yield', accrualDay: day },
      {
        $set: {
          chain: input.chain,
          protocol: input.protocol,
          asset: input.asset,
          status: 'confirmed',
          amount: accrued.toFixed(6),
          apy: input.apy,
          idempotencyKey: `yield:${input.vaultId}:${day}`,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    // A duplicate day is expected under concurrency; never fail the read path.
    logger.warn({ event: 'earn_yield_snapshot_failed', vaultId: input.vaultId, error: (error as Error).message });
    return null;
  }
}

export async function confirmedVolume(vaultId: string, since: Date): Promise<number> {
  const rows = await EarnLedgerEntry.aggregate<{ total: number }>([
    { $match: { vaultId, type: 'withdraw', status: 'confirmed', createdAt: { $gte: since } } },
    { $group: { _id: null, total: { $sum: { $toDouble: '$amount' } } } },
  ]);
  return rows[0]?.total || 0;
}
