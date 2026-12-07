import { Schema, model, models } from 'mongoose';

/** Per-address deposit scanner cursor and single-runner lease. */
const schema = new Schema(
  {
    _id: String,
    lt: String,
    lease: String,
    leaseUntil: Date,
  },
  { timestamps: true },
);

export const TonCursor = models.TonCursor || model('TonCursor', schema);
