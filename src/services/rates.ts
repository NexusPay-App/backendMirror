import { readCache, writeCache } from './redis';
const assets: Record<string, string> = {
  USDC: 'usd-coin', USDT: 'tether', BTC: 'bitcoin', ETH: 'ethereum',
  WBTC: 'bitcoin', WETH: 'ethereum', ARB: 'arbitrum', DAI: 'dai',
  XLM: 'stellar', SOL: 'solana', TON: 'the-open-network',
};
// CoinMarketCap ids for assets CoinGecko does not list. CMC reuses the symbol
// "BOT" for several unrelated tokens, so quotes must target the currency id.
const cmcAssets: Record<string, number> = { BOT: 40873 }; // slug bot-chain ("BOT Chain")
const TTL = 300;
// Memory fallback for when Redis is unavailable: without it every history row
// would hit the quote provider directly, which rate-limits (CoinGecko) or burns
// a paid credit (CoinMarketCap) per call.
const quoteCache = new Map<string, RateQuote>();
// A failed quote must not be retried on every row/request: history pages map
// up to 200 BOT records through here, and a dead provider would otherwise burn
// a full timeout per record. Retry after a short cool-down.
const quoteFailureRetryAt = new Map<string, number>();
const FAILURE_COOLDOWN_MS = 15_000;
// One in-flight provider call per token: concurrent history surfaces (home
// widget + history page + dashboard) must share a cold fetch instead of
// herding the quote provider and burning a paid CoinMarketCap credit each.
const quoteInflight = new Map<string, Promise<RateQuote>>();
export interface RateQuote { rate: number; source: string; quotedAt: string; }
function valid(quote: RateQuote) { return Number.isFinite(quote.rate) && quote.rate > 0 && Date.now() - Date.parse(quote.quotedAt) < TTL * 1000; }
async function freshQuote(token: string): Promise<RateQuote> {
  const cmcId = cmcAssets[token];
  if (cmcId === undefined && !assets[token]) throw new Error(`Unsupported quote asset: ${token}`);
  if (cmcId !== undefined && process.env.COINMARKETCAP_API_KEY) {
    try {
      const response = await fetch(`https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest?id=${cmcId}&convert=KES`, { headers: { 'X-CMC_PRO_API_KEY': process.env.COINMARKETCAP_API_KEY }, signal: AbortSignal.timeout(10000) });
      if (response.ok) {
        const json = await response.json() as Record<string, any>;
        const quote = { rate: json.data?.[cmcId]?.quote?.KES?.price, source: 'coinmarketcap', quotedAt: new Date().toISOString() };
        if (valid(quote)) return quote;
      }
    } catch { /* No live quote: surface the failure instead of inventing a price. */ }
  }
  if (!assets[token]) throw new Error(`A current exchange-rate quote is unavailable; payment was not priced`);
  try {
    const response = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${assets[token]}&vs_currencies=kes`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('Quote provider unavailable');
    const json = await response.json() as Record<string, { kes: number }>;
    const quote = { rate: json[assets[token]]?.kes, source: 'coingecko', quotedAt: new Date().toISOString() };
    if (valid(quote)) return quote;
  } catch { /* Try the configured secondary provider. */ }
  if (process.env.COINMARKETCAP_API_KEY) {
    const response = await fetch(`https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest?symbol=${token}&convert=KES`, { headers: { 'X-CMC_PRO_API_KEY': process.env.COINMARKETCAP_API_KEY }, signal: AbortSignal.timeout(10000) });
    if (response.ok) {
      const json = await response.json() as any;
      const quote = { rate: json.data?.[token]?.quote?.KES?.price, source: 'coinmarketcap', quotedAt: new Date().toISOString() };
      if (valid(quote)) return quote;
    }
  }
  throw new Error('A current exchange-rate quote is unavailable; payment was not priced');
}
export async function getRateQuote(tokenType = 'USDC', refresh = false): Promise<RateQuote> {
  const token = tokenType.toUpperCase();
  if (!assets[token] && cmcAssets[token] === undefined) throw new Error(`Unsupported quote asset: ${token}`);
  const key = `rates:v2:${token}:KES`;
  if (!refresh) {
    const value = await readCache(key);
    if (value) { const quote = JSON.parse(value); if (valid(quote)) return quote; }
    const memory = quoteCache.get(key);
    if (memory && valid(memory)) return memory;
    const retryAt = quoteFailureRetryAt.get(key);
    if (retryAt && Date.now() < retryAt) throw new Error('A current exchange-rate quote is unavailable; payment was not priced');
    const pending = quoteInflight.get(key);
    if (pending) return pending;
  }
  const work = (async () => {
    let quote: RateQuote;
    try {
      quote = await freshQuote(token);
    } catch (error) {
      quoteFailureRetryAt.set(key, Date.now() + FAILURE_COOLDOWN_MS);
      throw error;
    }
    quoteFailureRetryAt.delete(key);
    quoteCache.set(key, quote);
    await writeCache(key, TTL, JSON.stringify(quote));
    return quote;
  })();
  quoteInflight.set(key, work);
  try {
    return await work;
  } finally {
    if (quoteInflight.get(key) === work) quoteInflight.delete(key);
  }
}
export const getConversionRateWithCaching = async (tokenType = 'USDC') => (await getRateQuote(tokenType)).rate;
export const forceRefreshConversionRate = async (tokenType = 'USDC') => (await getRateQuote(tokenType, true)).rate;
export async function getRateInfo(): Promise<Record<string, unknown>> {
  return { current: Object.fromEntries(await Promise.all(Object.keys(assets).map(async token => {
    try { return [token, await getRateQuote(token)]; } catch { return [token, { available: false }]; }
  }))) };
}

// USD spot prices for portfolio totals (stablecoins short-circuit at $1).
const usdIds: Record<string, string> = {
  USDC: 'usd-coin', USDT: 'tether', DAI: 'dai', cUSD: 'celo-dollar',
  ETH: 'ethereum', WETH: 'ethereum', WBTC: 'bitcoin', BTC: 'bitcoin', ARB: 'arbitrum',
  XLM: 'stellar', SOL: 'solana', TON: 'the-open-network',
};
const usdTtlMs = 300_000;
const usdCache = new Map<string, { rate: number; at: number }>();

export interface MarketData {
  price: number;
  change24h: number;
  sparkline: number[];
  image?: string;
}

// USD coin ids reused for market snapshots.
const marketIds: Record<string, string> = { ...usdIds };
const marketCache = new Map<string, { data: Record<string, MarketData>; at: number }>();
const marketTtlMs = 300_000;

export function getSupportedMarketSymbols(): string[] {
  return Object.keys(marketIds);
}

export async function getMarketSnapshot(
  symbols?: string[],
): Promise<Record<string, MarketData>> {
  const requested = (symbols && symbols.length ? symbols : Object.keys(marketIds)).map((s) => s.toUpperCase());
  const uniqueSymbols = [...new Set(requested)].filter((s) => marketIds[s]);
  const cacheKey = uniqueSymbols.slice().sort().join(',');
  const cached = marketCache.get(cacheKey);
  if (cached && Date.now() - cached.at < marketTtlMs) return cached.data;

  const ids = [...new Set(uniqueSymbols.map((s) => marketIds[s]))];
  const result: Record<string, MarketData> = {};
  try {
    const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${ids.join(',')}&sparkline=true&price_change_percentage=24h`;
    const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (response.ok) {
      const json = (await response.json()) as Array<Record<string, any>>;
      const byId = new Map(json.map((row) => [row.id, row]));
      for (const symbol of uniqueSymbols) {
        const id = marketIds[symbol];
        const row = byId.get(id);
        if (!row) continue;
        const sparkline = Array.isArray(row.sparkline_in_7d?.price)
          ? (row.sparkline_in_7d.price as number[]).slice(-24)
          : [];
        result[symbol] = {
          price: Number(row.current_price) || 0,
          change24h: Number(row.price_change_percentage_24h) || 0,
          sparkline,
          image: typeof row.image === 'string' ? row.image : undefined,
        };
      }
    }
  } catch {
    /* fall through to stale cache */
  }
  if (Object.keys(result).length === 0 && cached) return cached.data;
  marketCache.set(cacheKey, { data: result, at: Date.now() });
  return result;
}

export async function getUsdRate(token: string): Promise<number> {
  const symbol = token.toUpperCase() === 'CUSD' ? 'cUSD' : token.toUpperCase();
  if (symbol === 'USDC' || symbol === 'USDT' || symbol === 'DAI' || symbol === 'cUSD') return 1;
  const cmcId = cmcAssets[symbol];
  if (cmcId !== undefined) {
    const cached = usdCache.get(symbol);
    if (cached && Date.now() - cached.at < usdTtlMs) return cached.rate;
    if (process.env.COINMARKETCAP_API_KEY) {
      try {
        const response = await fetch(`https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest?id=${cmcId}&convert=USD`, { headers: { 'X-CMC_PRO_API_KEY': process.env.COINMARKETCAP_API_KEY }, signal: AbortSignal.timeout(8000) });
        if (response.ok) {
          const json = await response.json() as Record<string, any>;
          const rate = Number(json.data?.[cmcId]?.quote?.USD?.price);
          if (Number.isFinite(rate) && rate > 0) {
            usdCache.set(symbol, { rate, at: Date.now() });
            return rate;
          }
        }
      } catch { /* fall through to stale cache */ }
    }
    return cached?.rate || 0;
  }
  const id = usdIds[symbol] || usdIds[token];
  if (!id) return 0;
  const cached = usdCache.get(symbol);
  if (cached && Date.now() - cached.at < usdTtlMs) return cached.rate;
  try {
    const response = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return cached?.rate || 0;
    const json = await response.json() as Record<string, { usd?: number }>;
    const rate = Number(json[id]?.usd);
    if (Number.isFinite(rate) && rate > 0) {
      usdCache.set(symbol, { rate, at: Date.now() });
      return rate;
    }
  } catch { /* fall through to stale cache */ }
  return cached?.rate || 0;
}
