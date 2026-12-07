import { Schema, model, models } from 'mongoose';

/**
 * Tokenized-stock order ledger.
 *
 * The row is written before Jupiter returns a transaction, the Solana signature
 * is persisted before broadcast, and an ambiguous send stays in `review`. Only
 * one order per user may be in flight, so a second check-in cannot start while
 * the first swap is unresolved.
 */
const schema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    idempotencyKey: { type: String, required: true },
    fingerprint: { type: String, required: true },
    network: { type: String, enum: ['mainnet'], required: true },
    side: { type: String, enum: ['check-in', 'check-out'], required: true },
    symbol: { type: String, required: true },
    stablecoin: { type: String, enum: ['USDC', 'USDT'], required: true },
    stockMint: { type: String, required: true },
    /** What the user gave up: stablecoin for check-in, stock for check-out. */
    inputAmount: { type: String, required: true },
    inputUnits: { type: String, required: true },
    /** What the user receives, in display units. */
    outputAmount: { type: String, required: true },
    outputUnits: { type: String, required: true },
    /** USD value at submission, for the daily cap. */
    notionalUsd: Number,
    priceUsd: Number,
    multiplier: Number,
    slippageBps: Number,
    quote: Schema.Types.Mixed,
    signedHash: String,
    transactionHash: String,
    /** Blockhash validity, so an expired transaction is not retried forever. */
    lastValidBlockHeight: Number,
    submittedAt: Date,
    reconciledAt: Date,
    reviewAttempts: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['preparing', 'submitted', 'pending', 'confirmed', 'failed', 'review'],
      default: 'preparing',
    },
    failureCode: String,
    failureReason: String,
  },
  { timestamps: true },
);

schema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
schema.index({ transactionHash: 1 }, { unique: true, sparse: true });
schema.index({ userId: 1, createdAt: -1 });
schema.index({ status: 1, createdAt: 1 });
// One active order per user, including ambiguous outcomes.
schema.index(
  { userId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ['preparing', 'submitted', 'pending', 'review'] },
    },
  },
);

export const StockOrder = models.StockOrder || model('StockOrder', schema);

export const STOCK_ACTIVE_STATUSES = ['preparing', 'submitted', 'pending', 'review'] as const;
