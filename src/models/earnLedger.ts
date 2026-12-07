import { Schema, model, models } from 'mongoose';

/**
 * Append-only Earn ledger.
 *
 * A row is written before anything is signed (`pending`), carries the chain
 * signature/hash as soon as one exists (`submitted`), and reaches a terminal
 * state only from chain confirmation. `idempotencyKey` is unique per user so a
 * retried request can never move funds twice.
 */
const schema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    vaultId: { type: String, required: true },
    chain: { type: String, required: true },
    protocol: { type: String, required: true },
    asset: { type: String, required: true },
    type: { type: String, enum: ['deposit', 'withdraw', 'yield'], required: true },
    status: {
      type: String,
      enum: ['pending', 'submitted', 'confirmed', 'failed', 'review'],
      default: 'pending',
    },
    idempotencyKey: { type: String, required: true },
    /** Human-readable asset amount (decimal string). */
    amount: String,
    /** Integer base units of the asset, when the action has an amount. */
    amountUnits: String,
    /** Vault shares (decimal string) when known. */
    shares: String,
    /** Annualized APY captured when the action was prepared. */
    apy: Number,
    transactionHash: String,
    explorerUrl: String,
    failureCode: String,
    failureReason: String,
    reconciledAt: Date,
    /** Yield snapshots key in `YYYY-MM-DD` form; unique per user/vault/day. */
    accrualDay: String,
    metadata: Schema.Types.Mixed,
  },
  { timestamps: true },
);

schema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
schema.index({ transactionHash: 1 }, { unique: true, sparse: true });
schema.index({ userId: 1, createdAt: -1 });
schema.index({ status: 1, createdAt: 1 });
schema.index({ userId: 1, vaultId: 1, type: 1, status: 1 });
schema.index(
  { userId: 1, vaultId: 1, accrualDay: 1 },
  { unique: true, partialFilterExpression: { type: 'yield' } },
);

export const EarnLedgerEntry = models.EarnLedgerEntry || model('EarnLedgerEntry', schema);
