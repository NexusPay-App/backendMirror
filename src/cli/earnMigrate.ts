import mongoose from 'mongoose';
import { connect } from '../services/database';
import { EarnLedgerEntry } from '../models/earnLedger';
import { EarnControl } from '../models/earnControl';

/**
 * `npm run earn:migrate`
 *
 * Creates the Earn collections and their declared indexes. Idempotent and safe
 * to re-run; preflight verifies the two unique indexes this writes.
 */
async function main() {
  await connect();
  try {
    await Promise.all([EarnLedgerEntry.createIndexes(), EarnControl.createIndexes()]);
    console.log('Earn collections and indexes are applied.');
  } finally {
    await mongoose.disconnect().catch(() => undefined);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
