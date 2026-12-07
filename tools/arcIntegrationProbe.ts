/**
 * Read-only Arc integration probe (local validation only — no sends, no keys).
 *
 * Verifies the Arc wiring end to end without moving funds:
 *   1. config surface (capabilities, bundler host, native currency, tokens)
 *   2. live mainnetReadiness inspection (chainId, factory code, USDC decimals,
 *      bundler entrypoints, Alchemy fee path — all read-only RPCs)
 *   3. unified wallet address derives identically on Arc and Arbitrum
 *   4. history collector reaches the Alchemy Arc host
 *
 * Usage: npx tsx tools/arcIntegrationProbe.ts
 */
import { paymentCapabilities } from '../src/config/chains';
import { bundlerUrlFor, nativeGasSymbol, paymentChain } from '../src/config/mainnetPayments';
import { getSupportedTokens } from '../src/config/tokens';
import { mainnetReadiness } from '../src/services/mainnetReadiness';
import { deriveSmartWalletAddress } from '../src/services/walletProvisioning';
import { fetchOnChainTransfers } from '../src/services/onChainHistory';

// Well-known public anvil test key — used only to compare derived addresses.
const PROBE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

function fail(message: string): never {
  console.error('FAIL:', message);
  process.exit(1);
}

async function main() {
  // 1. Config surface
  const arc = paymentCapabilities().find(network => network.id === 'arc');
  if (!arc) fail('paymentCapabilities is missing arc');
  if (arc.chainId !== 5042) fail(`arc chainId is ${arc.chainId}`);
  if (arc.gasToken !== 'USDC') fail(`arc gasToken is ${arc.gasToken}`);
  if (!arc.transfers) fail('arc transfers flag is false');
  if (nativeGasSymbol('arc') !== 'USDC') fail('nativeGasSymbol(arc) is not USDC');
  const tokens = getSupportedTokens('arc');
  if (tokens.length !== 1 || tokens[0] !== 'USDC') fail(`arc tokens are ${tokens.join(',')}`);
  const usdc = arc.tokens.find(token => token.symbol === 'USDC');
  if (usdc?.address !== '0x3600000000000000000000000000000000000000' || usdc.decimals !== 6) fail('arc USDC facade entry wrong');
  const bundler = bundlerUrlFor('arc');
  if (!bundler?.includes('arc-mainnet.g.alchemy.com')) fail(`unexpected arc bundler host: ${bundler}`);
  const chain = paymentChain('arc', 5042);
  if (chain.id !== 5042 || chain.nativeCurrency?.symbol !== 'USDC' || chain.nativeCurrency?.decimals !== 18) fail('paymentChain(arc) nativeCurrency wrong');
  console.log('OK config: gasToken USDC, transfers enabled, facade 0x3600…/6, bundler arc-mainnet, native USDC/18');

  // 2. Live readiness (read-only probes across all sendable networks)
  const readiness = await mainnetReadiness();
  const arcReady = readiness.networks.find(network => network.id === 'arc');
  if (!arcReady) fail('readiness response is missing arc');
  console.log('OK readiness arc:', JSON.stringify(arcReady));
  if (!arcReady.ready) fail(`arc readiness failed: ${(arcReady as { reason?: string }).reason}`);

  // 3. Unified address: same personal key must derive the same smart account.
  const onArbitrum = await deriveSmartWalletAddress(PROBE_KEY, 'arbitrum');
  const onArc = await deriveSmartWalletAddress(PROBE_KEY, 'arc');
  if (onArc.address.toLowerCase() !== onArbitrum.address.toLowerCase()) {
    fail(`unified address mismatch: arc=${onArc.address} arbitrum=${onArbitrum.address}`);
  }
  console.log('OK unified address on arc == arbitrum:', onArc.address);

  // 4. History collector must reach the Alchemy Arc host (empty is fine).
  const wallet = '0xE19CB4058F3472511b3A1AF43380200981121734';
  const rows = await fetchOnChainTransfers(wallet);
  console.log(`OK history: ${rows.length} rows total (arc host reachable; no Arc activity expected yet)`);

  console.log('ALL PASS');
}

main().catch(error => {
  console.error('FAIL:', error instanceof Error ? error.message : error);
  process.exit(1);
});
