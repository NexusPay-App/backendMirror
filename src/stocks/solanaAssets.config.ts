/**
 * Solana tokenized-stock registry (V1: five xStocks).
 *
 * Every mint below was read from the issuer's own Assets API on 2026-11-30:
 *   GET https://api.xstocks.fi/api/v2/public/assets/{symbol}
 *   → deployments[network === 'Solana'].address
 * Decimals were then read from each mint account: all five use 8, NOT the 6
 * used by the stablecoins. The issuer API does not publish decimals.
 *
 * Tickers are not unique on Solana and copycat tokens reuse them, so a mint is
 * only trusted after `verifyStockRegistry()` re-checks it against the same
 * endpoint (and the on-chain decimal count). Never replace a mint here with one
 * copied from an explorer, a DEX listing or a token list.
 */
export type StockSymbol = 'AAPLx' | 'NVDAx' | 'TSLAx' | 'MSFTx' | 'AMZNx';
export type StablecoinSymbol = 'USDC' | 'USDT';
/** Check-in spends stablecoin for stock; check-out sells stock for stablecoin. */
export type StockSide = 'check-in' | 'check-out';

export interface StockAsset {
  symbol: StockSymbol;
  name: string;
  type: 'xstock';
  /** Token-2022 mint, verified against the issuer's Assets API. */
  mint: string;
  /** Confirmed from the mint account; all V1 xStocks use 8 decimals. */
  decimals: number;
  /** Display balances are raw × multiplier (Scaled UI Amount extension). */
  multiplierSource: 'xstocks-api';
  tokenProgram: 'token-2022';
}

export interface StablecoinAsset {
  symbol: StablecoinSymbol;
  name: string;
  mint: string;
  decimals: number;
  tokenProgram: 'spl-token';
}

/** Network name used by the xStocks API for this deployment. */
export const XSTOCKS_NETWORK = 'Solana';
export const STOCK_NETWORK = 'mainnet' as const;

export const STOCK_ASSETS: readonly StockAsset[] = [
  {
    symbol: 'AAPLx',
    name: 'Apple xStock',
    type: 'xstock',
    mint: 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp',
    decimals: 8,
    multiplierSource: 'xstocks-api',
    tokenProgram: 'token-2022',
  },
  {
    symbol: 'NVDAx',
    name: 'NVIDIA xStock',
    type: 'xstock',
    mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh',
    decimals: 8,
    multiplierSource: 'xstocks-api',
    tokenProgram: 'token-2022',
  },
  {
    symbol: 'TSLAx',
    name: 'Tesla xStock',
    type: 'xstock',
    mint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB',
    decimals: 8,
    multiplierSource: 'xstocks-api',
    tokenProgram: 'token-2022',
  },
  {
    symbol: 'MSFTx',
    name: 'Microsoft xStock',
    type: 'xstock',
    mint: 'XspzcW1PRtgf6Wj92HCiZdjzKCyFekVD8P5Ueh3dRMX',
    decimals: 8,
    multiplierSource: 'xstocks-api',
    tokenProgram: 'token-2022',
  },
  {
    symbol: 'AMZNx',
    name: 'Amazon.com xStock',
    type: 'xstock',
    mint: 'Xs3eBt7uRfJX8QUs4suhyU8p2M6DoUDrJyWBa8LLZsg',
    decimals: 8,
    multiplierSource: 'xstocks-api',
    tokenProgram: 'token-2022',
  },
];

export const STABLE_COINS: Record<StablecoinSymbol, StablecoinAsset> = {
  USDC: {
    symbol: 'USDC',
    name: 'USD Coin',
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    decimals: 6,
    tokenProgram: 'spl-token',
  },
  USDT: {
    symbol: 'USDT',
    name: 'Tether USD',
    mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
    decimals: 6,
    tokenProgram: 'spl-token',
  },
};

/** Date the mints above were last confirmed against the issuer API. */
export const STOCK_REGISTRY_VERIFIED_AT = '2026-11-30';

/** Used in operator-facing copy when the feature switch is off. */
export const STOCKS_ENABLED_LABEL = 'Tokenized stocks';

/** Jupiter quotes are short-lived; the client must re-quote on submit. */
export const STOCK_QUOTE_TTL_MS = 45_000;
export const STOCK_DEFAULT_SLIPPAGE_BPS = 50;
/** Kept for the network fee and token-account rent while swapping. */
export const STOCK_SOL_FEE_BUFFER_UNITS = 10_000_000n; // 0.01 SOL

const STOCK_SYMBOLS = new Set<string>(STOCK_ASSETS.map(asset => asset.symbol));

export function isStockSymbol(value: string): value is StockSymbol {
  return STOCK_SYMBOLS.has(value);
}

export function isStablecoinSymbol(value: string): value is StablecoinSymbol {
  return value === 'USDC' || value === 'USDT';
}

export function stockAsset(symbol: string): StockAsset | undefined {
  return STOCK_ASSETS.find(asset => asset.symbol === symbol);
}

export function stocksEnabled(): boolean {
  return process.env.STOCKS_ENABLED !== 'false';
}

/** Per-asset override, e.g. STOCK_SLIPPAGE_BPS_AAPLX=100. */
export function stockSlippageBps(symbol: StockSymbol): number {
  const key = `STOCK_SLIPPAGE_BPS_${symbol.toUpperCase()}`;
  const configured = Number(process.env[key] ?? process.env.STOCK_SLIPPAGE_BPS);
  if (!Number.isFinite(configured) || configured < 0) return STOCK_DEFAULT_SLIPPAGE_BPS;
  return Math.min(1_000, Math.floor(configured));
}

/** Jupiter routes can be thin for tokenized equities; refuse abusive impact. */
export function maxPriceImpactPct(): number {
  const configured = Number(process.env.STOCK_MAX_PRICE_IMPACT_PCT || '3');
  return Number.isFinite(configured) && configured > 0 ? configured : 3;
}

export function minNotionalUsd(): number {
  const configured = Number(process.env.STOCK_MIN_NOTIONAL_USD || '1');
  return Number.isFinite(configured) && configured > 0 ? configured : 1;
}

export function maxNotionalUsd(): number {
  const configured = Number(process.env.STOCK_MAX_NOTIONAL_USD || '5000');
  return Number.isFinite(configured) && configured > 0 ? configured : 5_000;
}
