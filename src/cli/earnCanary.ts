import mongoose from 'mongoose';
import { connect } from '../services/database';
import { CanaryRefused, formatPreflight, parseCanaryArgs, runCanary } from '../earn/canary';

/**
 * `npm run earn:canary -- --chain <chain> --protocol <protocol> [--amount N]`
 *
 * Moves real money: a $10 deposit followed by a full withdrawal, capped at $10
 * in code. It refuses to start unless the real preflight is green. The JSON
 * report it writes is what enables the protocol later.
 */
async function main() {
  const args = parseCanaryArgs(process.argv.slice(2));
  await connect();
  try {
    const { report, file } = await runCanary(args).catch((error: unknown) => {
      if (error instanceof CanaryRefused) {
        console.error(`CANARY REFUSED: ${error.message}`);
        if (error.report) console.error(`\n${formatPreflight(error.report)}`);
        process.exit(2);
      }
      throw error;
    });
    console.log(`\n${report.status.toUpperCase()}: ${report.chain}/${report.protocol}`);
    for (const check of report.checks) {
      console.log(`  ${check.ok ? 'PASS' : 'FAIL'}  ${check.name}${check.detail ? ` — ${check.detail}` : ''}`);
    }
    if (report.deposit) console.log(`  deposit  ${report.deposit.transactionHash}`);
    if (report.withdraw) console.log(`  withdraw ${report.withdraw.transactionHash}`);
    console.log(`\nReport: ${file}`);
    if (report.status !== 'passed') process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => undefined);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
