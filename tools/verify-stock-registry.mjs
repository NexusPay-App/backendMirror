#!/usr/bin/env node
/**
 * Fails a deploy when the tokenized-stock registry no longer matches the issuer.
 *
 * Every mint in src/stocks/solanaAssets.config.ts is re-read from the xStocks
 * Assets API and from the mint account itself. Tickers are copyable on Solana, so
 * a mismatch means the app would trade the wrong token — the deploy must stop.
 */
const { verifyStockRegistry } = await import('../src/stocks/market.ts');

const result = await verifyStockRegistry('mainnet');
for (const asset of result.assets) {
  const detail = asset.verified
    ? `mint ok, ${asset.onchainDecimals} decimals`
    : `MISMATCH issuer=${asset.issuerMint ?? 'unreachable'} decimals=${asset.onchainDecimals ?? 'unreachable'}`;
  console.log(`${asset.verified ? 'PASS' : 'FAIL'} ${asset.symbol} ${asset.registryMint} — ${detail}`);
}

if (!result.allVerified) {
  console.error(
    'Stock registry verification failed. Do not deploy: the app would trade a token the issuer does not publish.',
  );
  process.exit(1);
}
console.log(`Stock registry verified for ${result.assets.length} tickers at ${result.verifiedAt}.`);
