import { STOCK_ASSETS, XSTOCKS_NETWORK, type StockSymbol } from './solanaAssets.config';

/**
 * Public (unauthenticated) xStocks endpoints. Only issuer data is read here:
 * asset metadata, indicative price, multiplier schedule and halt status.
 * Client-only endpoints (issuance, sweeping wallets, xChange RFQ) are
 * deliberately absent — V1 trades through Jupiter.
 */
const DEFAULT_BASE = 'https://api.xstocks.fi/api/v2';
const TIMEOUT_MS = 10_000;

export class XstocksApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'XstocksApiError';
  }
}

export interface XstocksDeployment {
  address?: string;
  network?: string;
  decimals?: number;
}

export interface XstocksTradingSession {
  openNow: boolean;
  currentPeriod?: string;
  tradingHoursMode?: string;
  nextChangeAt?: string;
  tradingHalted: boolean;
}

export interface XstocksAssetDetail {
  symbol?: string;
  name?: string;
  isTradingHalted?: boolean;
  allowedOperations?: string[];
  deployments?: XstocksDeployment[];
  trading?: {
    isTradingHalted?: boolean;
    openNow?: boolean;
    tradingHoursMode?: string;
    currentPeriod?: string;
    nextChangeAt?: string;
  };
}

export interface XstocksMultiplier {
  currentMultiplier?: number;
  newMultiplier?: number;
  activationDateTime?: number | string;
  reason?: string;
}

/** A price together with the moment it was received from the issuer. */
export interface XstocksPriceQuote {
  priceUsd: number;
  fetchedAt: string;
}

function baseUrl(): string {
  return (process.env.XSTOCKS_API_URL || DEFAULT_BASE).replace(/\/+$/, '');
}

async function getJson<T>(path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}${path}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new XstocksApiError(0, 'The xStocks data service is unreachable');
  }
  if (!response.ok)
    throw new XstocksApiError(response.status, 'The xStocks data service rejected the request');
  const payload = (await response.json().catch(() => null)) as T | null;
  if (!payload) throw new XstocksApiError(502, 'The xStocks data service returned an invalid response');
  return payload;
}

const cache = new Map<string, { expiresAt: number; storedAt: number; value: unknown }>();

async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value as T;
  const value = await load();
  const now = Date.now();
  cache.set(key, { expiresAt: now + ttlMs, storedAt: now, value });
  // Bound the cache; entries are small and keyed per symbol/endpoint.
  if (cache.size > 200) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  return value;
}

/** When the cached issuer payload was fetched, for staleness decisions. */
export function xstocksCacheAgeMs(key: string, now: number = Date.now()): number | undefined {
  const hit = cache.get(key);
  return hit ? now - hit.storedAt : undefined;
}

export function clearXstocksCache(): void {
  cache.clear();
}

export async function fetchXstockAsset(symbol: StockSymbol): Promise<XstocksAssetDetail> {
  return cached(`asset:${symbol}`, 60_000, () =>
    getJson<XstocksAssetDetail>(`/public/assets/${encodeURIComponent(symbol)}`),
  );
}

/**
 * Indicative USD price. The payload is only `{ quote }` — no timestamp — so the
 * age recorded here is when we received it, which is what staleness is measured
 * against.
 */
export async function fetchXstockPriceQuote(symbol: StockSymbol): Promise<XstocksPriceQuote> {
  const receivedAt = Date.now();
  const payload = await cached(`price:${symbol}`, 10_000, () =>
    getJson<Record<string, unknown>>(`/public/assets/${encodeURIComponent(symbol)}/price-data`),
  );
  const raw = payload.quote ?? payload.price ?? payload.lastPrice ?? payload.value;
  const priceUsd = Number(raw);
  if (!Number.isFinite(priceUsd) || priceUsd <= 0)
    throw new XstocksApiError(502, `No usable price is published for ${symbol}`);
  const cacheAge = xstocksCacheAgeMs(`price:${symbol}`) ?? 0;
  return {
    priceUsd,
    fetchedAt: new Date(receivedAt - cacheAge).toISOString(),
  };
}

export async function fetchXstockPrice(symbol: StockSymbol): Promise<number> {
  return (await fetchXstockPriceQuote(symbol)).priceUsd;
}

export async function fetchXstockMultiplier(
  symbol: StockSymbol,
  network: string = XSTOCKS_NETWORK,
): Promise<XstocksMultiplier> {
  return cached(`multiplier:${symbol}:${network}`, 60_000, () =>
    getJson<XstocksMultiplier>(
      `/public/assets/${encodeURIComponent(symbol)}/multiplier?network=${encodeURIComponent(network)}`,
    ),
  );
}

export interface XstocksStatus {
  tradingHalted: boolean;
  allowedOperations: string[];
}

export async function fetchXstockStatus(symbol: StockSymbol): Promise<XstocksStatus> {
  const payload = await cached(`status:${symbol}`, 30_000, () =>
    getJson<Record<string, any>>(`/public/system/status/${encodeURIComponent(symbol)}`),
  );
  const allowed = Array.isArray(payload.allowedOperations)
    ? payload.allowedOperations.map(String)
    : [];
  return {
    // The status endpoint spells the two halt flags differently from the asset
    // endpoint; missing any of them let a halted market look tradable.
    tradingHalted:
      payload.isMarketTradingHalted === true ||
      payload.isAtomicTradingHalted === true ||
      payload.isTradingHalted === true ||
      payload.tradingHalted === true ||
      payload.trading?.isTradingHalted === true,
    allowedOperations: allowed,
  };
}

/**
 * Whether the underlying exchange is currently in session.
 *
 * The issuer trades 24/5, so `openNow: false` does not block an order — it is
 * surfaced as a notice because the token price tracks a closed market.
 */
export async function fetchXstockTradingSession(
  symbol: StockSymbol,
): Promise<XstocksTradingSession> {
  const asset = await fetchXstockAsset(symbol);
  return {
    openNow: asset.trading?.openNow !== false,
    currentPeriod: asset.trading?.currentPeriod,
    tradingHoursMode: asset.trading?.tradingHoursMode,
    nextChangeAt: asset.trading?.nextChangeAt,
    tradingHalted:
      asset.trading?.isTradingHalted === true || asset.isTradingHalted === true,
  };
}

/** Issuer's Solana mint for a symbol, straight from the Assets API. */
export async function fetchIssuerSolanaMint(symbol: StockSymbol): Promise<string | undefined> {
  const asset = await fetchXstockAsset(symbol);
  return asset.deployments?.find(item => item.network === XSTOCKS_NETWORK)?.address;
}

/** Every registry mint, read from the issuer, for startup/diagnostic checks. */
export async function fetchIssuerSolanaMints(): Promise<Map<string, string>> {
  const resolved = await Promise.all(
    STOCK_ASSETS.map(async asset => ({
      symbol: asset.symbol as string,
      mint: await fetchIssuerSolanaMint(asset.symbol).catch(() => undefined),
    })),
  );
  const mints = new Map<string, string>();
  for (const entry of resolved) if (entry.mint) mints.set(entry.symbol, entry.mint);
  return mints;
}
