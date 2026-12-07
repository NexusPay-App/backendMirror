/**
 * Runs the real Blend adapter under Node (via tsx) and prints the vault as JSON.
 *
 * `@blend-capital/blend-sdk` pulls in an ESM-only dependency, which Jest's
 * CommonJS runtime cannot load on Node 22. Node itself can, and so cantsx, so the
 * live test shells out to this probe instead of mocking the SDK. Same adapter
 * code, same mainnet Soroban RPC.
 */
import { BlendV2Adapter } from '../../src/earn/adapters/blendV2';

async function main() {
  const vault = await new BlendV2Adapter().getVault('blend-v2-stellar-fixed-usdc');
  process.stdout.write(JSON.stringify(vault));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
