import { Schema, model, models } from 'mongoose';

/**
 * Ops kill switch that can be flipped without a deploy.
 *
 * Keys are namespaced: `earn:global`, `protocol:<protocol>` and `vault:<vaultId>`.
 * A row only ever disables; deleting it restores service. The environment can
 * disable too (`EARN_KILL_SWITCH`), but cannot override a database kill switch.
 */
const schema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    disabled: { type: Boolean, default: true },
    reason: String,
    updatedBy: String,
  },
  { timestamps: true },
);

export const EarnControl = models.EarnControl || model('EarnControl', schema);
