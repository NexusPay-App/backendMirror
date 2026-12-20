import { Schema, model, models } from 'mongoose';

const schema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    version: { type: String, required: true },
    acknowledgedAt: { type: Date, default: () => new Date() },
  },
  { timestamps: true },
);

schema.index({ userId: 1, version: 1 }, { unique: true });

export const EarnDisclosureAck =
  models.EarnDisclosureAck || model('EarnDisclosureAck', schema);