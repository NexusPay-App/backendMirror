import { Schema, model, models } from 'mongoose';

/**
 * One Stellar or Solana account per owner per network. Public data only: the
 * shared Ed25519 seed is derived on demand and never persisted. Addresses are
 * pinned at creation so a derivation change can never strand funds.
 *
 * Deliberately separate from `ChainAccount`, which tracks EVM smart accounts.
 */
const schema = new Schema(
  {
    ownerId: { type: Schema.Types.ObjectId, required: true },
    ownerType: { type: String, enum: ['user', 'business'], required: true },
    chain: { type: String, enum: ['stellar', 'solana'], required: true },
    network: { type: String, enum: ['mainnet', 'testnet'], required: true },
    address: { type: String, required: true },
    publicKey: { type: String, required: true },
    active: { type: Boolean, default: false },
  },
  { timestamps: true },
);

schema.index({ ownerId: 1, ownerType: 1, chain: 1, network: 1 }, { unique: true });
schema.index({ chain: 1, network: 1, address: 1 });

export const NonEvmAccount = models.NonEvmAccount || model('NonEvmAccount', schema);
