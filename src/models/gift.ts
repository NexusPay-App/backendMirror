import { Schema, model, models, type Document } from 'mongoose';

export type GiftStatus =
  | 'funding_amount'
  | 'funding_gas'
  | 'pending'
  | 'claiming'
  | 'claimed'
  | 'refunding'
  | 'refunded'
  | 'failed';

export type GiftNetwork =
  | 'botchain'
  | 'botchain-testnet'
  | 'base'
  | 'arbitrum'
  | 'ethereum'
  | 'arc'
  | 'ton'
  | 'ton-testnet'
  | 'solana'
  | 'solana-testnet'
  | 'stellar'
  | 'stellar-testnet';

export type GiftTokenSymbol = 'USDT' | 'USDC' | 'ETH' | 'TON' | 'SOL' | 'XLM';

export const GIFT_NETWORKS: GiftNetwork[] = [
  'botchain',
  'botchain-testnet',
  'base',
  'arbitrum',
  'ethereum',
  'arc',
  'ton',
  'ton-testnet',
  'solana',
  'solana-testnet',
  'stellar',
  'stellar-testnet',
];

export const GIFT_TOKEN_SYMBOLS: GiftTokenSymbol[] = [
  'USDT',
  'USDC',
  'ETH',
  'TON',
  'SOL',
  'XLM',
];

export interface GiftEscrow {
  address: string;
  privateKey: string;
}

export interface IGift extends Document {
  codeHash: string;
  senderId: unknown;
  senderAddress: string;
  recipientIdentifier: string;
  recipientHint: string;
  network: GiftNetwork;
  tokenSymbol: GiftTokenSymbol;
  amount: string;
  amountUnits: string;
  gasFloatUnits: string;
  escrow: GiftEscrow;
  status: GiftStatus;
  fundTransferId?: string;
  gasTransferId?: string;
  payoutTransferId?: string;
  refundUsdtTransferId?: string;
  refundGasTransferId?: string;
  claimantUserId?: unknown;
  claimDestination?: string;
  claimOpHash?: string;
  refundOpHash?: string;
  expiresAt?: Date;
  failureReason?: string;
}

const schema = new Schema(
  {
    // HMAC of the human-facing code: the plaintext code exists only in the
    // create response, never at rest.
    codeHash: { type: String, required: true, unique: true },
    senderId: { type: Schema.Types.ObjectId, required: true },
    senderAddress: { type: String, required: true },
    recipientIdentifier: { type: String, required: true },
    recipientHint: { type: String, required: true },
    network: {
      type: String,
      enum: GIFT_NETWORKS,
      required: true,
    },
    tokenSymbol: {
      type: String,
      enum: GIFT_TOKEN_SYMBOLS,
      required: true,
      default: 'USDT',
    },
    amount: { type: String, required: true },
    amountUnits: { type: String, required: true },
    gasFloatUnits: { type: String, required: true },
    escrow: {
      address: { type: String, required: true },
      privateKey: { type: String, required: true },
    },
    status: {
      type: String,
      enum: [
        'funding_amount',
        'funding_gas',
        'pending',
        'claiming',
        'claimed',
        'refunding',
        'refunded',
        'failed',
      ],
      default: 'funding_amount',
      index: true,
    },
    fundTransferId: String,
    gasTransferId: String,
    payoutTransferId: String,
    refundUsdtTransferId: String,
    refundGasTransferId: String,
    claimantUserId: Schema.Types.ObjectId,
    claimDestination: String,
    claimOpHash: String,
    refundOpHash: String,
    expiresAt: { type: Date, index: true },
    failureReason: String,
  },
  { timestamps: true },
);
schema.index({ senderId: 1, createdAt: -1 });
schema.index({ status: 1, expiresAt: 1 });

export const Gift = models.Gift || model('Gift', schema);
