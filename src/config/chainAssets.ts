import type { StellarNetwork } from './stellar';
import type { SolanaNetwork } from './solana';
import { getTonConfig, USDT_DECIMALS, type TonNetwork } from './ton';
import { STOCK_ASSETS } from '../stocks/solanaAssets.config';

export type ChainAssetKind = 'native' | 'stellar' | 'spl' | 'jetton';
export type AssetChain = 'ton' | 'stellar' | 'solana';

export interface ChainAsset {
  symbol: string;
  name: string;
  kind: ChainAssetKind;
  decimals: number;
  /** Stellar asset code. */
  code?: string;
  /** Stellar issuer account. */
  issuer?: string;
  /** Solana SPL mint or TON jetton master. */
  mint?: string;
  /** Solana token program; xStocks are Token-2022 mints. */
  tokenProgram?: 'spl-token' | 'token-2022';
}

export interface PublicChainAsset {
  symbol: string;
  name: string;
  kind: ChainAssetKind;
  decimals: number;
  transferable: boolean;
}

const STELLAR_ASSET_DECIMALS = 7;

/** Circle's issuers, used only when the env override is absent. */
const STELLAR_USDC_ISSUER: Record<StellarNetwork, string> = {
  mainnet: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  testnet: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
};

/** Canonical Solana mints on mainnet. Testnet has no reliable stablecoin mints. */
const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOLANA_USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
/** Wormhole wrapped BTC (Portal), 8 decimals. Override with SOLANA_BTC_MINT. */
const SOLANA_WBTC_MINT = '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh';

function envName(base: string, network: string): string {
  return `${base}_${network.toUpperCase()}`;
}

function read(base: string, network: string): string {
  return (process.env[envName(base, network)] || '').trim();
}

export function stellarAssets(network: StellarNetwork): ChainAsset[] {
  const assets: ChainAsset[] = [
    { symbol: 'XLM', name: 'Stellar Lumens', kind: 'native', decimals: STELLAR_ASSET_DECIMALS },
  ];
  const add = (symbol: string, name: string, defaultCode: string, base: string, fallback = '') => {
    const issuer = read(base, network) || fallback;
    if (!issuer) return;
    assets.push({
      symbol,
      name,
      kind: 'stellar',
      decimals: STELLAR_ASSET_DECIMALS,
      code: (process.env[`STELLAR_${symbol}_ASSET_CODE`] || defaultCode).trim(),
      issuer,
    });
  };
  add('USDC', 'USD Coin', 'USDC', 'STELLAR_USDC_ISSUER', STELLAR_USDC_ISSUER[network]);
  add('USDT', 'Tether USD', 'USDT', 'STELLAR_USDT_ISSUER');
  add('BTC', 'Bitcoin (Stellar)', 'BTC', 'STELLAR_BTC_ISSUER');
  return assets;
}

export function solanaAssets(network: SolanaNetwork): ChainAsset[] {
  const assets: ChainAsset[] = [
    { symbol: 'SOL', name: 'Solana', kind: 'native', decimals: 9 },
  ];
  if (network !== 'mainnet') return assets;
  const add = (symbol: string, name: string, defaultMint: string, decimals: number) => {
    const mint = read(`SOLANA_${symbol}_MINT`, network) || defaultMint;
    if (!mint) return;
    assets.push({ symbol, name, kind: 'spl', decimals, mint });
  };
  add('USDC', 'USD Coin', SOLANA_USDC_MINT, 6);
  add('USDT', 'Tether USD', SOLANA_USDT_MINT, 6);
  add(
    'BTC',
    'Wrapped Bitcoin (Solana)',
    SOLANA_WBTC_MINT,
    Math.max(0, Number(process.env.SOLANA_BTC_DECIMALS) || 8),
  );
  // Tokenized stocks are real Token-2022 balances in the same wallet, so the
  // send path can move them out to any Solana wallet as well as swap them.
  for (const stock of STOCK_ASSETS)
    assets.push({
      symbol: stock.symbol,
      name: stock.name,
      kind: 'spl',
      decimals: stock.decimals,
      mint: stock.mint,
      tokenProgram: 'token-2022',
    });
  return assets;
}

export function tonAssets(network: TonNetwork): ChainAsset[] {
  const config = getTonConfig(network);
  const assets: ChainAsset[] = [
    { symbol: 'TON', name: 'Toncoin', kind: 'native', decimals: 9 },
  ];
  if (config.usdtMaster)
    assets.push({
      symbol: 'USDT',
      name: 'Tether USD (TON)',
      kind: 'jetton',
      decimals: USDT_DECIMALS,
      mint: config.usdtMaster,
    });
  return assets;
}

export function chainAssets(
  chain: AssetChain,
  network: StellarNetwork | SolanaNetwork | TonNetwork,
): ChainAsset[] {
  if (chain === 'stellar') return stellarAssets(network as StellarNetwork);
  if (chain === 'solana') return solanaAssets(network as SolanaNetwork);
  return tonAssets(network as TonNetwork);
}

/**
 * Resolve a requested symbol to a supported asset. An empty request means the
 * chain's native coin, so existing clients that never send `asset` keep working.
 */
export function findChainAsset(
  chain: AssetChain,
  network: string,
  symbol?: string | null,
): ChainAsset | undefined {
  const list = chainAssets(chain, network as never);
  const wanted = (symbol || '').trim().toUpperCase() || list[0].symbol;
  return list.find(item => item.symbol === wanted);
}

export function publicAssets(chain: AssetChain, network: string, transfers: boolean): PublicChainAsset[] {
  return chainAssets(chain, network as never).map(asset => ({
    symbol: asset.symbol,
    name: asset.name,
    kind: asset.kind,
    decimals: asset.decimals,
    transferable: transfers && (chain !== 'ton' || asset.kind === 'native'),
  }));
}
