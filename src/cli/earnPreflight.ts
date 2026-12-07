import mongoose from 'mongoose';
import { connect } from '../services/database';
import { formatPreflight, runPreflight } from '../earn/preflight';

/**
 * `npm run earn:preflight`
 *
 * Read-only. Exits 1 when any check fails so it can gate a deploy or a canary.
 */
async function main() {
  await connect().catch(error => {
    console.error(`Database connection failed: ${(error as Error).message}`);
    process.exitCode = 1;
  });
  try {
    const report = await runPreflight();
    console.log(formatPreflight(report));
    const failed = report.checks.filter(check => check.state === 'fail').length;
    console.log('');
    console.log(
      report.ok
        ? `PREFLIGHT PASSED (${report.checks.length} checks)`
        : `PREFLIGHT FAILED (${failed} of ${report.checks.length} checks)`,
    );
    if (!report.ok) process.exitCode = 1;
  } finally {
    await mongoose.disconnect().catch(() => undefined);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
