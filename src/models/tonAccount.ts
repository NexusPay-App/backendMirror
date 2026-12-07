import { Schema, model, models } from 'mongoose';

/**
 * One TON wallet per owner per network. Public data only: the Ed25519 seed is
 * derived on demand inside the signing boundary and is never persisted.
 */
const schema = new Schema(
  {
    ownerId: { type: Schema.Types.ObjectId, required: true },
    ownerType: { type: String, enum: ['user', 'business'], required: true },
    network: { type: String, enum: ['mainnet', 'testnet'], required: true },
    address: { type: String, required: true },
    addressFriendly: { type: String, required: true },
    publicKey: { type: String, required: true },
    walletVersion: { type: String, default: 'v4r2', immutable: true },
    deployed: { type: Boolean, default: false },
  },
  { timestamps: true },
);

schema.index({ ownerId: 1, ownerType: 1, network: 1 }, { unique: true });
schema.index({ network: 1, updatedAt: -1 });

export const TonAccount = models.TonAccount || model('TonAccount', schema);
