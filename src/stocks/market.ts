import { formatAmount } from '../utils/amounts';
import { getSolanaConfig, type SolanaNetwork } from '../config/solana';
import {
  getSolanaAssetBalanceUnits,
  getSolanaBalanceUnits,
  resolveSolanaAccount,
} from '../services/solanaWallet';
import { ChainPaymentError } from '../services/chainErrors';
import {
  STABLE_COINS,
  STOCK_ASSETS,
  STOCK_NETWORK,
  type StablecoinSymbol,
  type StockAsset,
  type StockSymbol,
  stockAsset,
} from './solanaAssets.config';
import {
  fetchIssuerSolanaMint,
  fetchXstockMultiplier,
  fetchXstockPriceQuote,
  fetchXstockStatus,
  fetchXstockTradingSession,
} from './xstocksClient';

/**
 * Market and balance reads for tokenized stocks.
 *
 * On Solana the raw on-chain balance never changes for corporate actions: the
 * multiplier lives in the mint's Scaled UI Amount extension and every displayed
 * amount is raw × multiplier. Transfers and swaps always use the raw amount.
 */
const MULTIPLIER_SCALE = 1_000_000_000n;

export interface OnchainMintState {
  decimals: number;
  multiplier?: number;
  multiplierEffectiveAt?: string;
  pendingMultiplier?: number;
  paused: boolean;
}

export interface StockSnapshot {
  symbol: StockSymbol;
  name: string;
  mint: string;
  decimals: number;
  available: boolean;
  priceUsd: number | null;
  /** When the issuer price was received; staleness is measured from here. */
  priceAsOf?: string;
  priceStale: boolean;
  multiplier: number;
  multiplierSource: 'on-chain' | 'xstocks-api';
  pendingMultiplier?: number;
  activationDateTime?: string;
  tradingHalted: boolean;
  paused: boolean;
  /** Underlying exchange session, shown as a notice rather than a block. */
  marketOpen?: boolean;
  marketSession?: string;
  nextMarketChangeAt?: string;
  closedMarket: boolean;
  unavailableReason?: string;
  /** 24h price change % from the public market (CoinGecko), for the asset card. */
  change24h?: number | null;
  /** 7d sparkline (last 24 points) from the public market, for the asset card. */
  sparkline?: number[];
  /** Icon URL from the public market, for the asset card. */
  image?: string;
  marketCap?: number;
  volume24h?: number;
  high24h?: number;
  low24h?: number;
}

/** An issuer price older than this is not good enough to price an order. */
export function priceMaxAgeMs(): number {
  const configured = Number(process.env.STOCK_PRICE_MAX_AGE_MS || '60000');
  return Number.isFinite(configured) && configured > 0 ? configured : 60_000;
}

export interface StockHolding {
  symbol: StockSymbol;
  name: string;
  decimals: number;
  rawUnits: string;
  balanceUnits: string;
  balance: string;
  multiplier: number;
  priceUsd: number | null;
  valueUsd: number | null;
  /** Market detail from the public market (CoinGecko), for asset cards/graphs. */
  change24h?: number | null;
  sparkline?: number[];
  image?: string;
  marketCap?: number;
  volume24h?: number;
  high24h?: number;
  low24h?: number;
  marketOpen?: boolean;
  marketSession?: string;
  closedMarket?: boolean;
  priceStale?: boolean;
  priceAsOf?: string;
}

export interface StockBalances {
  network: typeof STOCK_NETWORK;
  address: string;
  solBalance: string;
  stablecoins: { symbol: StablecoinSymbol; balance: string; balanceUnits: string }[];
  holdings: StockHolding[];
  totalValueUsd: number;
}

export function multiplierPpm(multiplier: number): bigint {
  if (!Number.isFinite(multiplier) || multiplier <= 0)
    throw new ChainPaymentError(
      'MARKET_DATA_UNAVAILABLE',
      'The multiplier for this token is unavailable right now.',
      503,
    );
  const ppm = BigInt(Math.round(multiplier * 1_000_000_000));
  if (ppm <= 0n)
    throw new ChainPaymentError(
      'MARKET_DATA_UNAVAILABLE',
      'The multiplier for this token is unavailable right now.',
      503,
    );
  return ppm;
}

/** Scaled (displayed) units for a raw on-chain amount. */
export function rawToDisplayUnits(rawUnits: bigint, ppm: bigint): bigint {
  if (rawUnits <= 0n) return 0n;
  return (rawUnits * ppm) / MULTIPLIER_SCALE;
}

/** Raw units to move for a desired displayed amount (never rounds down). */
export function displayToRawUnits(displayUnits: bigint, ppm: bigint): bigint {
  if (displayUnits <= 0n) return 0n;
  return (displayUnits * MULTIPLIER_SCALE + ppm - 1n) / ppm;
}

export interface ScaledUiAmountLike {
  multiplier?: number | string | null;
  newMultiplier?: number | string | null;
  newMultiplierEffectiveTimestamp?: number | string | null;
}

export interface ResolvedMultiplier {
  multiplier?: number;
  pendingMultiplier?: number;
  effectiveAtMs?: number;
}

/**
 * The multiplier in force at `nowSeconds`, from a mint's Scaled UI Amount config.
 *
 * The issuer publishes the next multiplier ahead of time and it takes effect at
 * a fixed timestamp. Raw balances and every transfer stay on raw units, so only
 * the displayed amount changes when the pending multiplier activates — which is
 * why pricing must go through this function rather than reading `multiplier`.
 */
export function resolveScaledMultiplier(
  scaled: ScaledUiAmountLike | null | undefined,
  nowSeconds: number,
): ResolvedMultiplier {
  if (!scaled) return {};

  const current = Number(scaled.multiplier);
  const pending = Number(scaled.newMultiplier ?? 0);
  const effectiveAt = Number(scaled.newMultiplierEffectiveTimestamp ?? 0);
  const pendingIsSet = Number.isFinite(pending) && pending > 0;
  const activatesAt = pendingIsSet && Number.isFinite(effectiveAt) && effectiveAt > 0 ? effectiveAt : 0;
  const active = activatesAt > 0 && nowSeconds >= activatesAt ? pending : current;

  return {
    multiplier: Number.isFinite(active) && active > 0 ? active : undefined,
    pendingMultiplier: pendingIsSet ? pending : undefined,
    effectiveAtMs: activatesAt > 0 ? activatesAt * 1000 : undefined,
  };
}

async function solanaSdk() {
  const [{ Connection, PublicKey }, spl] = await Promise.all([
    import('@solana/web3.js'),
    import('@solana/spl-token'),
  ]);
  return { Connection, PublicKey, spl: spl as any };
}

/** Decimals, scaled-UI multiplier and paused state straight from the mint. */
const mintStateCache = new Map<string, { expiresAt: number; value: OnchainMintState }>();
const MINT_STATE_TTL_MS = 30_000;

export async function readOnchainMintState(
  network: SolanaNetwork,
  mint: string,
): Promise<OnchainMintState> {
  const cacheKey = `${network}:${mint}`;
  const cached = mintStateCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const config = getSolanaConfig(network);
  const { Connection, PublicKey, spl } = await solanaSdk();
  const connection = new Connection(config.rpc, 'confirmed');
  const address = new PublicKey(mint);
  const account = await connection.getParsedAccountInfo(address);
  if (!account?.value)
    throw new ChainPaymentError(
      'MARKET_DATA_UNAVAILABLE',
      'This token mint could not be read on chain.',
      503,
    );

  const mintInfo = await spl.getMint(
    connection,
    address,
    'confirmed',
    spl.TOKEN_2022_PROGRAM_ID,
  );

  const scaled = spl.getScaledUiAmountConfig?.(mintInfo) ?? null;
  const pausable = spl.getPausableConfig?.(mintInfo) ?? null;
  const resolved = resolveScaledMultiplier(scaled, Math.floor(Date.now() / 1000));

  const result: OnchainMintState = {
    decimals: mintInfo.decimals,
    multiplier: resolved.multiplier,
    pendingMultiplier: resolved.pendingMultiplier,
    multiplierEffectiveAt: resolved.effectiveAtMs
      ? new Date(resolved.effectiveAtMs).toISOString()
      : undefined,
    paused: pausable?.paused === true,
  };
  mintStateCache.set(cacheKey, { expiresAt: Date.now() + MINT_STATE_TTL_MS, value: result });
  if (mintStateCache.size > 50) {
    const oldest = mintStateCache.keys().next().value;
    if (oldest) mintStateCache.delete(oldest);
  }
  return result;
}

/** CoinGecko coin ids for the tokenized stocks, used for market detail (change/sparkline). */
const STOCK_COINGECKO_IDS: Record<StockSymbol, string> = {
  AAPLx: 'apple-xstock',
  NVDAx: 'nvidia-xstock',
  TSLAx: 'tesla-xstock',
  MSFTx: 'microsoft-xstock',
  AMZNx: 'amazon-xstock',
};

export interface StockMarketDetail {
  price: number;
  change24h: number;
  sparkline: number[];
  image?: string;
  marketCap?: number;
  volume24h?: number;
  high24h?: number;
  low24h?: number;
}

const stockDetailCache = new Map<string, { expiresAt: number; value: Record<string, StockMarketDetail> }>();
const STOCK_DETAIL_TTL_MS = 60_000;
let stockDetailInFlight: Promise<Record<string, StockMarketDetail>> | null = null;

export async function getStockMarketDetail(): Promise<Record<string, StockMarketDetail>> {
  const cached = stockDetailCache.get('all');
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (stockDetailInFlight) return stockDetailInFlight;
  stockDetailInFlight = (async () => {
    const ids = Object.values(STOCK_COINGECKO_IDS);
    const result: Record<string, StockMarketDetail> = {};
    try {
      const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${ids.join(',')}&sparkline=true&price_change_percentage=24h`;
      const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (response.ok) {
        const json = (await response.json()) as Array<Record<string, any>>;
        const byId = new Map(json.map(row => [row.id, row]));
        for (const [symbol, id] of Object.entries(STOCK_COINGECKO_IDS)) {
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
            marketCap: Number(row.market_cap) || undefined,
            volume24h: Number(row.total_volume) || undefined,
            high24h: Number(row.high_24h) || undefined,
            low24h: Number(row.low_24h) || undefined,
          };
        }
      }
    } catch {
      /* fall through to stale cache */
    }
    if (Object.keys(result).length === 0) {
      const stale = stockDetailCache.get('all');
      if (stale) return stale.value;
    }
    stockDetailCache.set('all', { expiresAt: Date.now() + STOCK_DETAIL_TTL_MS, value: result });
    return result;
  })();
  try {
    return await stockDetailInFlight;
  } finally {
    stockDetailInFlight = null;
  }
}


export async function getStockSnapshot(
  symbol: StockSymbol,
  network: SolanaNetwork = STOCK_NETWORK,
): Promise<StockSnapshot> {
  const asset = stockAsset(symbol);
  if (!asset)
    throw new ChainPaymentError(
      'UNSUPPORTED_ASSET',
      `${symbol} is not one of the supported tokenized stocks.`,
      400,
    );

  const [priceResult, statusResult, onchainResult, apiMultiplierResult, sessionResult] =
    await Promise.allSettled([
      fetchXstockPriceQuote(asset.symbol),
      fetchXstockStatus(asset.symbol),
      readOnchainMintState(network, asset.mint),
      fetchXstockMultiplier(asset.symbol),
      fetchXstockTradingSession(asset.symbol),
    ]);

  const onchain = onchainResult.status === 'fulfilled' ? onchainResult.value : undefined;
  const apiMultiplier =
    apiMultiplierResult.status === 'fulfilled' ? apiMultiplierResult.value : undefined;
  const multiplier = onchain?.multiplier ?? Number(apiMultiplier?.currentMultiplier ?? 0);
  const priceQuote = priceResult.status === 'fulfilled' ? priceResult.value : undefined;
  const priceUsd = priceQuote?.priceUsd ?? null;
  const priceAsOf = priceQuote?.fetchedAt;
  const priceStale =
    !!priceAsOf && Date.now() - Date.parse(priceAsOf) > priceMaxAgeMs();
  const status = statusResult.status === 'fulfilled' ? statusResult.value : undefined;
  const session = sessionResult.status === 'fulfilled' ? sessionResult.value : undefined;
  const closedMarket = session?.openNow === false;
  const marketDetail = (await getStockMarketDetail())[asset.symbol];

  if (onchain && onchain.decimals !== asset.decimals)
    throw new ChainPaymentError(
      'MARKET_DATA_UNAVAILABLE',
      `${asset.symbol} does not match the verified token registry. Trading is paused for it.`,
      503,
    );

  const unavailableReason =
    priceUsd === null
      ? 'No price is published for this token right now.'
      : priceStale
        ? 'The issuer price is stale, so this token cannot be priced right now.'
        : !Number.isFinite(multiplier) || multiplier <= 0
          ? 'The token multiplier is unavailable right now.'
          : status === undefined
            ? 'Trading status could not be confirmed.'
            : undefined;

  return {
    symbol: asset.symbol,
    name: asset.name,
    mint: asset.mint,
    decimals: asset.decimals,
    available: !unavailableReason,
    priceUsd,
    priceAsOf,
    priceStale,
    multiplier: Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1,
    multiplierSource: onchain?.multiplier ? 'on-chain' : 'xstocks-api',
    pendingMultiplier: onchain?.pendingMultiplier ?? apiMultiplier?.newMultiplier,
    activationDateTime:
      onchain?.multiplierEffectiveAt ??
      (apiMultiplier?.activationDateTime !== undefined
        ? String(apiMultiplier.activationDateTime)
        : undefined),
    tradingHalted: (status?.tradingHalted ?? false) || (session?.tradingHalted ?? false),
    paused: onchain?.paused ?? false,
    marketOpen: session?.openNow,
    marketSession: session?.currentPeriod,
    nextMarketChangeAt: session?.nextChangeAt,
    closedMarket,
    unavailableReason,
    change24h: marketDetail?.change24h ?? null,
    sparkline: marketDetail?.sparkline ?? [],
    image: marketDetail?.image,
    marketCap: marketDetail?.marketCap,
    volume24h: marketDetail?.volume24h,
    high24h: marketDetail?.high24h,
    low24h: marketDetail?.low24h,
  };
}

const stockMarketCache = new Map<string, { expiresAt: number; value: StockSnapshot[] }>();
const STOCK_MARKET_TTL_MS = 30_000;

export async function getStockMarket(
  network: SolanaNetwork = STOCK_NETWORK,
): Promise<StockSnapshot[]> {
  const cacheKey = String(network);
  const cached = stockMarketCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = await Promise.all(
    STOCK_ASSETS.map(async asset => {
      try {
        return await getStockSnapshot(asset.symbol, network);
      } catch (error) {
        return {
          symbol: asset.symbol,
          name: asset.name,
          mint: asset.mint,
          decimals: asset.decimals,
          available: false,
          priceUsd: null,
          priceStale: false,
          multiplier: 1,
          multiplierSource: 'xstocks-api' as const,
          tradingHalted: true,
          paused: true,
          closedMarket: false,
          unavailableReason: 'Market data for this token is unavailable right now.',
        } satisfies StockSnapshot;
      }
    }),
  );
  stockMarketCache.set(cacheKey, { expiresAt: Date.now() + STOCK_MARKET_TTL_MS, value });
  if (stockMarketCache.size > 10) {
    const oldest = stockMarketCache.keys().next().value;
    if (oldest) stockMarketCache.delete(oldest);
  }
  return value;
}

function chainAssetFor(asset: StockAsset) {
  return {
    symbol: asset.symbol,
    name: asset.name,
    kind: 'spl' as const,
    decimals: asset.decimals,
    mint: asset.mint,
  };
}

export async function getStockBalances(
  user: { _id: unknown; privateKey?: string },
  network: SolanaNetwork = STOCK_NETWORK,
): Promise<StockBalances> {
  const config = getSolanaConfig(network);
  const account = await resolveSolanaAccount(user, network);
  const [solUnits, snapshots, ...stableUnits] = await Promise.all([
    getSolanaBalanceUnits(config, account.address),
    getStockMarket(network),
    ...(Object.keys(STABLE_COINS) as StablecoinSymbol[]).map(symbol =>
      getSolanaAssetBalanceUnits(config, account.address, {
        symbol,
        name: STABLE_COINS[symbol].name,
        kind: 'spl',
        decimals: STABLE_COINS[symbol].decimals,
        mint: STABLE_COINS[symbol].mint,
      }).catch(() => 0n),
    ),
  ]);

  const rawBalances = await Promise.all(
    snapshots.map(snapshot =>
      getSolanaAssetBalanceUnits(
        config,
        account.address,
        chainAssetFor(stockAsset(snapshot.symbol) as StockAsset),
      ).catch(() => 0n),
    ),
  );

  const holdings: StockHolding[] = snapshots.map((snapshot, index) => {
    const rawUnits = rawBalances[index] ?? 0n;
    const ppm = multiplierPpm(snapshot.multiplier);
    const displayUnits = rawToDisplayUnits(rawUnits, ppm);
    const valueUsd =
      snapshot.priceUsd === null
        ? null
        : Number(formatAmount(displayUnits, snapshot.decimals)) * snapshot.priceUsd;
    return {
      symbol: snapshot.symbol,
      name: snapshot.name,
      decimals: snapshot.decimals,
      rawUnits: rawUnits.toString(),
      balanceUnits: displayUnits.toString(),
      balance: formatAmount(displayUnits, snapshot.decimals),
      multiplier: snapshot.multiplier,
      priceUsd: snapshot.priceUsd,
      valueUsd: valueUsd === null ? null : Number(valueUsd.toFixed(2)),
      change24h: snapshot.change24h,
      sparkline: snapshot.sparkline,
      image: snapshot.image,
      marketCap: snapshot.marketCap,
      volume24h: snapshot.volume24h,
      high24h: snapshot.high24h,
      low24h: snapshot.low24h,
      marketOpen: snapshot.marketOpen,
      marketSession: snapshot.marketSession,
      closedMarket: snapshot.closedMarket,
      priceStale: snapshot.priceStale,
      priceAsOf: snapshot.priceAsOf,
    };
  });

  return {
    network: STOCK_NETWORK,
    address: account.address,
    solBalance: formatAmount(solUnits, 9),
    stablecoins: (Object.keys(STABLE_COINS) as StablecoinSymbol[]).map((symbol, index) => {
      const units = stableUnits[index] ?? 0n;
      return {
        symbol,
        balance: formatAmount(units, STABLE_COINS[symbol].decimals),
        balanceUnits: units.toString(),
      };
    }),
    holdings,
    totalValueUsd: Number(
      holdings.reduce((total, holding) => total + (holding.valueUsd ?? 0), 0).toFixed(2),
    ),
  };
}

export interface RegistryVerification {
  symbol: StockSymbol;
  registryMint: string;
  issuerMint?: string;
  mintMatches: boolean;
  onchainDecimals?: number;
  decimalsMatch: boolean;
  verified: boolean;
}

/**
 * Cross-check every registry mint against the issuer's Assets API and the
 * on-chain mint. Tickers are copyable; only this comparison is authoritative.
 */
export async function verifyStockRegistry(
  network: SolanaNetwork = STOCK_NETWORK,
): Promise<{ verifiedAt: string; allVerified: boolean; assets: RegistryVerification[] }> {
  const assets = await Promise.all(
    STOCK_ASSETS.map(async asset => {
      const [issuerMint, onchain] = await Promise.all([
        fetchIssuerSolanaMint(asset.symbol).catch(() => undefined),
        readOnchainMintState(network, asset.mint).catch(() => undefined),
      ]);
      const mintMatches = !!issuerMint && issuerMint === asset.mint;
      const decimalsMatch = onchain ? onchain.decimals === asset.decimals : false;
      return {
        symbol: asset.symbol,
        registryMint: asset.mint,
        issuerMint,
        mintMatches,
        onchainDecimals: onchain?.decimals,
        decimalsMatch,
        verified: mintMatches && decimalsMatch,
      } satisfies RegistryVerification;
    }),
  );

  return {
    verifiedAt: new Date().toISOString(),
    allVerified: assets.every(asset => asset.verified),
    assets,
  };
}
