import { Schema, model, models } from 'mongoose';

/**
 * TON ledger. Mirrors the BOT ledger rules: the row is written before anything
 * is signed, in-flight rows lock the sender, and deposits share the collection
 * with outgoing payments so history is one stream.
 */
const schema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    idempotencyKey: { type: String, required: true },
    fingerprint: { type: String, required: true },
    network: { type: String, enum: ['mainnet', 'testnet'], required: true },
    direction: { type: String, enum: ['outgoing', 'incoming'], default: 'outgoing' },
    sender: { type: String, required: true },
    recipient: { type: String, required: true },
    token: { type: String, enum: ['TON'], default: 'TON' },
    amount: { type: String, required: true },
    amountUnits: { type: String, required: true },
    memo: String,
    merchantId: String,
    /** Key for deposit replay protection: deposit:<network>:<txHash>:<lt>. */
    depositKey: { type: String },
    seqno: Number,
    /** Hash of the signed external message, persisted before submission. */
    signedHash: String,
    lt: String,
    transactionHash: String,
    actualFeeUnits: String,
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
schema.index({ depositKey: 1 }, { unique: true, sparse: true });
schema.index({ transactionHash: 1 }, { unique: true, sparse: true });
schema.index({ userId: 1, createdAt: -1 });
schema.index({ network: 1, direction: 1, createdAt: -1 });
// One active debit per TON account, including ambiguous outcomes, until reconciled.
schema.index(
  { network: 1, sender: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ['preparing', 'submitted', 'pending', 'review'] },
    },
  },
);

export const TonTransfer = models.TonTransfer || model('TonTransfer', schema);
