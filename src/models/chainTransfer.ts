import { Schema, model, models } from 'mongoose';

/**
 * Stellar/Solana ledger. Same invariants as the TON ledger: the row is written
 * before anything is signed, a signed hash/signature is persisted before
 * broadcast, and in-flight rows pin the sender so no second debit can start.
 */
const schema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    idempotencyKey: { type: String, required: true },
    fingerprint: { type: String, required: true },
    chain: { type: String, enum: ['stellar', 'solana'], required: true },
    network: { type: String, enum: ['mainnet', 'testnet'], required: true },
    direction: { type: String, enum: ['outgoing', 'incoming'], default: 'outgoing' },
    sender: { type: String, required: true },
    recipient: { type: String, required: true },
    token: { type: String, required: true },
    amount: { type: String, required: true },
    amountUnits: { type: String, required: true },
    memo: String,
    /** Stellar transaction hash or Solana signature, persisted pre-broadcast. */
    signedHash: String,
    transactionHash: String,
    ledger: String,
    actualFeeUnits: String,
    status: {
      type: String,
      enum: ['preparing', 'submitted', 'pending', 'confirmed', 'failed', 'review'],
      default: 'preparing',
    },
    failureCode: String,
    failureReason: String,
    /** Set when the confirmation receipt email was claimed, so it sends once. */
    receiptEmailSentAt: Date,
  },
  { timestamps: true },
);

schema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
schema.index({ transactionHash: 1 }, { unique: true, sparse: true });
schema.index({ userId: 1, createdAt: -1 });
schema.index({ chain: 1, network: 1, direction: 1, createdAt: -1 });
// One active debit per chain/network/sender, including ambiguous outcomes.
schema.index(
  { chain: 1, network: 1, sender: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ['preparing', 'submitted', 'pending', 'review'] },
    },
  },
);

export const ChainTransfer = models.ChainTransfer || model('ChainTransfer', schema);
