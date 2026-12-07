import { Schema, model, models, type Document } from 'mongoose';

/**
 * EVM gift legs (funding/payout/refund). The regular token send pipeline
 * (`sendToken`) has no transfer record of its own, so the gift system keeps
 * its own ledger here: one row per attempt, created *before* the send so a
 * crash between sign and receipt is visible to the reconcile worker instead
 * of silently losing the idempotency key.
 *
 * Status lifecycle mirrors the other ledgers: preparing → submitted →
 * confirmed | failed | review.
 */
export const GIFT_TRANSFER_STATUSES = [
  'preparing',
  'submitted',
  'pending',
  'confirmed',
  'failed',
  'review',
] as const;

export type GiftTransferStatus = (typeof GIFT_TRANSFER_STATUSES)[number];

export interface IGiftTransfer extends Document {
  giftId: unknown;
  senderId: unknown;
  network: string;
  kind: 'funding_amount' | 'funding_gas' | 'payout' | 'refund_amount' | 'refund_gas';
  tokenSymbol: string;
  amount: string;
  recipient: string;
  status: GiftTransferStatus;
  transactionHash?: string;
  idempotencyKey: string;
  failureCode?: string;
  failureReason?: string;
}

const schema = new Schema(
  {
    giftId: { type: Schema.Types.ObjectId, required: true, index: true },
    senderId: { type: Schema.Types.ObjectId, required: true },
    network: { type: String, required: true, enum: [
      'base',
      'arbitrum',
      'ethereum',
      'arc',
    ] },
    kind: {
      type: String,
      required: true,
      enum: ['funding_amount', 'funding_gas', 'payout', 'refund_amount', 'refund_gas'],
    },
    tokenSymbol: { type: String, required: true },
    amount: { type: String, required: true },
    recipient: { type: String, required: true },
    status: {
      type: String,
      enum: [...GIFT_TRANSFER_STATUSES],
      required: true,
      default: 'preparing',
    },
    transactionHash: { type: String, index: true },
    idempotencyKey: { type: String, required: true, unique: true },
    failureCode: String,
    failureReason: String,
  },
  { timestamps: true },
);
schema.index({ giftId: 1, kind: 1, createdAt: -1 });

export const GiftTransfer = models.GiftTransfer || model('GiftTransfer', schema);
