import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { Escrow } from '../models/escrowModel';
import { BotTransfer } from '../models/botTransfer';
import { reconcileBotTransfer } from '../services/botchainTransfers';
import { TonTransfer } from '../models/tonTransfer';
import { reconcileTonTransfer } from '../services/tonTransfers';
import { getTonConfig } from '../config/ton';
import { getBotConfig } from '../config/botchain';
import { standardResponse, handleError } from '../services/utils';
import { getConversionRateWithCaching, getRateQuote, getUsdRate, type RateQuote } from '../services/rates';
import { getTransactionDirection } from '../services/transactionDirection';
import { getWalletBalance } from '../services/platformWallet';
import { fetchOnChainTransfers, type OnChainTransfer } from '../services/onChainHistory';
import { ChainTransfer } from '../models/chainTransfer';
import { fetchChainActivity, type ChainActivity } from '../services/chainHistory';
import { resolveStellarAccount } from '../services/stellarWallet';
import { resolveSolanaAccount } from '../services/solanaWallet';
import { reconcileStellarTransfer } from '../services/stellarTransfers';
import { reconcileSolanaTransfer } from '../services/solanaTransfers';
import { getStellarConfig } from '../config/stellar';
import { getSolanaConfig } from '../config/solana';
import { findChainAsset } from '../config/chainAssets';
import { redis, isRedisConnected } from '../utils/redis';
import { ensureRedisReady } from '../config/redis';
import { memHistoryCached, memHistoryStore } from '../utils/txHistoryCache';

// Cache utility functions — the in-memory history snapshot already mirrors
// these, so when Redis is down (or still booting) we skip the command instead
// of paying the ~2s reconnect wait per request; one kick starts the connection
// in the background so later requests find it warm again.
const getCachedData = async (key: string): Promise<any> => {
    if (!isRedisConnected()) {
        void ensureRedisReady().catch(() => undefined);
        return null;
    }
    try {
        const cached = await redis.get(key);
        return cached ? JSON.parse(cached) : null;
    } catch (error) {
        console.error('Error getting cached data:', error);
        return null;
    }
};

const setCachedData = async (key: string, data: any, ttlSeconds: number): Promise<void> => {
    if (!isRedisConnected()) return;
    try {
        await redis.setex(key, ttlSeconds, JSON.stringify(data));
    } catch (error) {
        console.error('Error setting cached data:', error);
    }
};

/**
 * Resolve `promise` with `fallback` once `deadlineAt` passes. History merge
 * phases (quote lookups, BOT reconcile, on-chain mapping) run under one request
 * budget: a slow provider must degrade the row's values or freshness, never
 * push the whole response past the client's timeout.
 */
function raceToDeadline<T>(promise: Promise<T>, fallback: T, deadlineAt?: number): Promise<T> {
    if (!deadlineAt) return promise;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
        promise.catch(() => undefined);
        return Promise.resolve(fallback);
    }
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => resolve(fallback), remaining);
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });
}

/**
 * Enhanced transaction status validation and correction
 * This function validates transaction status based on blockchain data
 */
async function validateAndCorrectTransactionStatus(tx: any): Promise<any> {
  const metadata = tx.metadata || {};
  const tokenSymbol = metadata.tokenType || tx.tokenType || 'USDC';
  const chainName = metadata.chain || tx.chain || 'arbitrum';
  const cryptoAmount = typeof tx.cryptoAmount === 'string' ? parseFloat(tx.cryptoAmount) : tx.cryptoAmount;
  
  // If transaction has a blockchain hash, it should be considered successful
  if (tx.cryptoTransactionHash && tx.cryptoTransactionHash.length > 0) {
    // Check if the status is incorrectly marked as failed
    if (tx.status === 'failed' || tx.status === 'error') {
      console.log(`🔄 Correcting transaction status: ${tx.transactionId} has blockchain hash but marked as ${tx.status}`);
      
      // Update the transaction status to completed
      try {
        await Escrow.findByIdAndUpdate(tx._id, {
          status: 'completed',
          completedAt: tx.completedAt || new Date(),
          'metadata.statusCorrected': true,
          'metadata.correctedAt': new Date(),
          'metadata.originalStatus': tx.status
        });
        
        console.log(`✅ Status corrected for transaction ${tx.transactionId}: ${tx.status} → completed`);
        
        // Update the local transaction object
        tx.status = 'completed';
        if (!tx.completedAt) {
          tx.completedAt = new Date();
        }
      } catch (updateError) {
        console.error(`❌ Failed to update transaction status for ${tx.transactionId}:`, updateError);
      }
    }
  }
  
  // If transaction has no blockchain hash but is marked as completed, it might be incorrect
  if (!tx.cryptoTransactionHash && tx.status === 'completed') {
    console.log(`⚠️ Transaction ${tx.transactionId} marked as completed but has no blockchain hash`);
    
    // For transactions without blockchain hashes, check if they should be pending or failed
    const transactionAge = Math.floor((Date.now() - new Date(tx.createdAt).getTime()) / (1000 * 60 * 60)); // hours
    
    // If transaction is older than 24 hours and has no blockchain hash, mark as failed
    if (transactionAge > 24) {
      try {
        await Escrow.findByIdAndUpdate(tx._id, {
          status: 'failed',
          'metadata.statusCorrected': true,
          'metadata.correctedAt': new Date(),
          'metadata.originalStatus': 'completed',
          'metadata.correctionReason': 'No blockchain hash found after 24 hours'
        });
        
        console.log(`✅ Status corrected for transaction ${tx.transactionId}: completed → failed (no blockchain hash)`);
        
        // Update the local transaction object
        tx.status = 'failed';
      } catch (updateError) {
        console.error(`❌ Failed to update transaction status for ${tx.transactionId}:`, updateError);
      }
    }
  }
  
  return tx;
}

/**
 * Map a BOT transfer record into the same enhanced-history shape as legacy transactions
 * so every chain renders through one shared list.
 */
async function mapBotTransaction(record: any, deadlineAt?: number) {
  const network = getBotConfig(record.network);
  const status = record.status === 'confirmed' ? 'completed' : record.status === 'failed' ? 'failed' : 'pending';
  const type = record.merchantId ? 'crypto_to_till' : 'token_transfer';
  const amount = Number(record.amount);
  const symbol = record.token;
  const decimals = network.tokens[symbol as keyof typeof network.tokens]?.decimals ?? 18;
  // USDT follows the same stablecoin ≈ $1 convention as legacy records. BOT is
  // valued from the CoinMarketCap quote; until a live quote exists both the USD
  // and KES values stay honestly "Price unavailable" — never invented at $1.
  const isStable = symbol === 'USDT';
  let usdValue = 0;
  let kesValue = 0;
  let kesRate = 0;
  if (isStable) {
    usdValue = amount;
    try {
      kesRate = await raceToDeadline(getConversionRateWithCaching('USDT'), 0, deadlineAt);
      kesValue = amount * kesRate;
    } catch { /* Values stay zero when no rate is available; the status remains honest. */ }
  } else if (symbol === 'BOT') {
    try {
      const usdRate = await raceToDeadline(getUsdRate('BOT'), 0, deadlineAt);
      if (usdRate > 0) usdValue = amount * usdRate;
    } catch { /* Unpriced below when the quote provider is unavailable. */ }
    try {
      const quote = await raceToDeadline<RateQuote | null>(getRateQuote('BOT'), null, deadlineAt);
      if (quote) {
        kesRate = quote.rate;
        kesValue = amount * kesRate;
      }
    } catch { /* Unpriced below when the quote provider is unavailable. */ }
  }
  const usdPriced = isStable ? amount > 0 : usdValue > 0;
  const kesPriced = isStable ? amount > 0 : kesValue > 0;
  const createdAt = record.createdAt;
  const completedAt = status === 'completed' ? (record.completedAt || record.updatedAt || createdAt) : null;
  const ageMinutes = Math.floor((Date.now() - new Date(createdAt).getTime()) / (1000 * 60));
  const processingTimeSeconds = completedAt ? Math.floor((new Date(completedAt).getTime() - new Date(createdAt).getTime()) / 1000) : null;
  const txHash = record.transactionHash || null;
  const explorerUrl = txHash ? `${network.explorer}/tx/${txHash}` : null;
  const incoming = record.direction === 'incoming';
  const summary = status === 'failed'
    ? `Failed: ${amount} ${symbol} on ${network.name}`
    : `${incoming ? 'Received' : record.merchantId ? 'Merchant payment' : 'Sent'} ${amount} ${symbol} on ${network.name}`;
  return {
    id: String(record._id),
    type,
    status,
    direction: getTransactionDirection(type, record.direction),
    token: { symbol, name: getTokenName(symbol), amount, decimals },
    values: {
      fiat: { amount: 0, currency: 'KES', formatted: '—' },
      usd: { amount: usdValue, formatted: usdPriced ? `$${usdValue.toFixed(2)}` : 'Price unavailable', rate: amount ? usdValue / amount : 0 },
      kes: { amount: kesValue, formatted: kesPriced ? `KES ${Math.round(kesValue).toLocaleString()}` : 'Price unavailable', rate: kesRate }
    },
    blockchain: {
      chain: record.network,
      network: network.name,
      txHash,
      explorerUrl,
      explorerName: 'BOT Explorer'
    },
    portfolio: {
      impact: getPortfolioImpact(type, status),
      direction: getPortfolioImpact(type, status) === 'positive' ? '+' : getPortfolioImpact(type, status) === 'negative' ? '-' : '=',
      description: getPortfolioDescription(type, status)
    },
    timing: {
      createdAt,
      completedAt,
      processingTimeSeconds,
      ageMinutes,
      formatted: {
        created: new Date(createdAt).toLocaleString(),
        completed: completedAt ? new Date(completedAt).toLocaleString() : null
      }
    },
    references: {
      transactionId: String(record._id),
      recipient: record.recipient || null,
      recipientAddress: record.recipient || null,
      recipientPhone: null,
      recipientEmail: null,
      retryCount: 0
    },
    dashboard: {
      priority: getTransactionPriority(status, ageMinutes),
      category: getTransactionCategory(type),
      statusColor: getStatusColor(status),
      icon: getTransactionIcon(type),
      summary
    }
  };
}

/**
 * Map a TON transfer record into the same enhanced-history shape as legacy
 * transactions so every chain renders through one shared list.
 */
async function mapTonTransaction(record: any, deadlineAt?: number) {
  const network = getTonConfig(record.network);
  const status = record.status === 'confirmed' ? 'completed' : record.status === 'failed' ? 'failed' : 'pending';
  const type = record.merchantId ? 'crypto_to_till' : 'token_transfer';
  const amount = Number(record.amount);
  const symbol = record.token || 'TON';
  const decimals = symbol === 'USDT' ? 6 : 9;
  const isStable = symbol === 'USDT';
  let usdValue = 0;
  let kesValue = 0;
  let kesRate = 0;
  if (isStable) {
    usdValue = amount;
    try {
      kesRate = await raceToDeadline(getConversionRateWithCaching('USDT'), 0, deadlineAt);
      kesValue = amount * kesRate;
    } catch { /* Values stay zero when no rate is available. */ }
  } else {
    try {
      const usdRate = await raceToDeadline(getUsdRate('TON'), 0, deadlineAt);
      if (usdRate > 0) usdValue = amount * usdRate;
    } catch { /* Unpriced below when the quote provider is unavailable. */ }
    try {
      const quote = await raceToDeadline<RateQuote | null>(getRateQuote('TON'), null, deadlineAt);
      if (quote) {
        kesRate = quote.rate;
        kesValue = amount * kesRate;
      }
    } catch { /* Unpriced below. */ }
  }
  const usdPriced = isStable ? amount > 0 : usdValue > 0;
  const kesPriced = isStable ? amount > 0 : kesValue > 0;
  const createdAt = record.createdAt;
  const completedAt = status === 'completed' ? (record.completedAt || record.updatedAt || createdAt) : null;
  const ageMinutes = Math.floor((Date.now() - new Date(createdAt).getTime()) / (1000 * 60));
  const processingTimeSeconds = completedAt ? Math.floor((new Date(completedAt).getTime() - new Date(createdAt).getTime()) / 1000) : null;
  const txHash = record.transactionHash || null;
  const explorerUrl = txHash ? `${network.explorer}/tx/${txHash}` : null;
  const incoming = record.direction === 'incoming';
  const summary = status === 'failed'
    ? `Failed: ${amount} ${symbol} on ${network.name}`
    : `${incoming ? 'Received' : record.merchantId ? 'Merchant payment' : 'Sent'} ${amount} ${symbol} on ${network.name}`;
  return {
    id: String(record._id),
    type,
    status,
    direction: getTransactionDirection(type, record.direction),
    token: { symbol, name: getTokenName(symbol), amount, decimals },
    values: {
      fiat: { amount: 0, currency: 'KES', formatted: '—' },
      usd: { amount: usdValue, formatted: usdPriced ? `$${usdValue.toFixed(2)}` : 'Price unavailable', rate: amount ? usdValue / amount : 0 },
      kes: { amount: kesValue, formatted: kesPriced ? `KES ${Math.round(kesValue).toLocaleString()}` : 'Price unavailable', rate: kesRate }
    },
    blockchain: {
      chain: record.network === 'testnet' ? 'ton-testnet' : 'ton',
      network: network.name,
      txHash,
      explorerUrl,
      explorerName: 'TON Explorer'
    },
    portfolio: {
      impact: getPortfolioImpact(type, status),
      direction: getPortfolioImpact(type, status) === 'positive' ? '+' : getPortfolioImpact(type, status) === 'negative' ? '-' : '=',
      description: getPortfolioDescription(type, status)
    },
    timing: {
      createdAt,
      completedAt,
      processingTimeSeconds,
      ageMinutes,
      formatted: {
        created: new Date(createdAt).toLocaleString(),
        completed: completedAt ? new Date(completedAt).toLocaleString() : null
      }
    },
    references: {
      transactionId: String(record._id),
      recipient: record.recipient || null,
      recipientAddress: record.recipient || null,
      recipientPhone: null,
      recipientEmail: null,
      retryCount: 0
    },
    dashboard: {
      priority: getTransactionPriority(status, ageMinutes),
      category: getTransactionCategory(type),
      statusColor: getStatusColor(status),
      icon: getTransactionIcon(type),
      summary
    }
  };
}

/**
 * Shared mapper for Stellar/Solana rows. App transfers and chain-read activity
 * both land in the same enhanced-history shape as Escrow/BOT rows.
 */
async function mapChainRow(
  row: {
    id: string;
    chain: 'stellar' | 'solana';
    network: string;
    txHash: string | null;
    direction: 'incoming' | 'outgoing';
    symbol: string;
    amount: number;
    createdAt: Date;
    from: string;
    to: string;
    status: string;
  },
  deadlineAt?: number,
) {
  const config = row.chain === 'stellar' ? getStellarConfig(row.network) : getSolanaConfig(row.network);
  const incoming = row.direction === 'incoming';
  const type = incoming ? 'deposit' : 'token_transfer';
  const status = row.status === 'confirmed' || row.status === 'completed'
    ? 'completed'
    : row.status === 'failed'
      ? 'failed'
      : 'pending';
  const asset = findChainAsset(row.chain, row.network, row.symbol);
  const decimals = asset?.decimals ?? (row.chain === 'stellar' ? 7 : 9);
  const isStable = ['USDC', 'USDT', 'DAI'].includes(row.symbol);
  let usdValue = 0;
  let kesValue = 0;
  let kesRate = 0;
  if (isStable) {
    usdValue = row.amount;
    try {
      kesRate = await raceToDeadline(getConversionRateWithCaching(row.symbol), 0, deadlineAt);
      kesValue = row.amount * kesRate;
    } catch { /* Leave unpriced rather than inventing a KES value. */ }
  } else {
    try {
      const usdRate = await raceToDeadline(getUsdRate(row.symbol), 0, deadlineAt);
      if (usdRate > 0) usdValue = row.amount * usdRate;
    } catch { /* Unpriced below. */ }
    try {
      kesRate = await raceToDeadline(getConversionRateWithCaching(row.symbol), 0, deadlineAt);
      kesValue = row.amount * kesRate;
    } catch { /* Unpriced below. */ }
  }
  const usdPriced = isStable ? row.amount > 0 : usdValue > 0;
  const kesPriced = isStable ? row.amount > 0 : kesValue > 0;
  const completedAt = status === 'completed' ? row.createdAt : null;
  const ageMinutes = Math.floor((Date.now() - new Date(row.createdAt).getTime()) / (1000 * 60));
  const cluster = row.chain === 'solana' ? getSolanaConfig(row.network).cluster : '';
  const explorerUrl = row.txHash
    ? `${config.explorer}/tx/${row.txHash}${cluster}`
    : null;
  const counterparty = incoming ? row.from : row.to;
  const summary = status === 'failed'
    ? `Failed: ${row.amount} ${row.symbol} on ${config.name}`
    : `${incoming ? 'Received' : 'Sent'} ${row.amount} ${row.symbol} on ${config.name}`;

  return {
    id: row.id,
    type,
    status,
    direction: getTransactionDirection(type, row.direction),
    token: {
      symbol: row.symbol,
      name: asset?.name || getTokenName(row.symbol),
      amount: row.amount,
      decimals,
    },
    values: {
      fiat: { amount: 0, currency: 'KES', formatted: '—' },
      usd: {
        amount: usdValue,
        formatted: usdPriced ? `$${usdValue.toFixed(2)}` : 'Price unavailable',
        rate: row.amount ? usdValue / row.amount : 0,
      },
      kes: {
        amount: kesValue,
        formatted: kesPriced ? `KES ${Math.round(kesValue).toLocaleString()}` : 'Price unavailable',
        rate: kesRate,
      },
    },
    blockchain: {
      chain: row.network === 'testnet' ? `${row.chain}-testnet` : row.chain,
      network: config.name,
      txHash: row.txHash,
      explorerUrl,
      explorerName: row.chain === 'stellar' ? 'Stellar Expert' : 'Solana Explorer',
    },
    portfolio: {
      impact: getPortfolioImpact(type, status),
      direction:
        getPortfolioImpact(type, status) === 'positive'
          ? '+'
          : getPortfolioImpact(type, status) === 'negative'
            ? '-'
            : '=',
      description: getPortfolioDescription(type, status),
    },
    timing: {
      createdAt: row.createdAt,
      completedAt,
      processingTimeSeconds: null,
      ageMinutes,
      formatted: {
        created: new Date(row.createdAt).toLocaleString(),
        completed: completedAt ? new Date(completedAt).toLocaleString() : null,
      },
    },
    references: {
      transactionId: row.id,
      recipient: counterparty,
      recipientAddress: counterparty,
      recipientPhone: null,
      recipientEmail: null,
      retryCount: 0,
    },
    dashboard: {
      priority: getTransactionPriority(status, ageMinutes),
      category: getTransactionCategory(type),
      statusColor: getStatusColor(status),
      icon: getTransactionIcon(type),
      summary,
    },
  };
}

/** A Stellar/Solana payment recorded by the app itself. */
function mapChainTransfer(record: any, deadlineAt?: number) {
  return mapChainRow(
    {
      id: `chain:${String(record._id)}`,
      chain: record.chain,
      network: record.network,
      txHash: record.transactionHash || null,
      direction: record.direction === 'incoming' ? 'incoming' : 'outgoing',
      symbol: String(record.token || '').toUpperCase(),
      amount: Number(record.amount) || 0,
      createdAt: record.createdAt,
      from: String(record.sender || ''),
      to: String(record.recipient || ''),
      status: record.status,
    },
    deadlineAt,
  );
}

/** A transfer spotted directly on the Stellar/Solana ledger. */
function mapChainActivity(activity: ChainActivity, deadlineAt?: number) {
  return mapChainRow(
    {
      id: `chain:${activity.chain}:${activity.network}:${activity.txHash}:${activity.tokenSymbol}:${activity.direction}`,
      chain: activity.chain,
      network: activity.network,
      txHash: activity.txHash,
      direction: activity.direction,
      symbol: activity.tokenSymbol,
      amount: activity.amount,
      createdAt: activity.createdAt,
      from: activity.fromAddress,
      to: activity.toAddress,
      status: 'confirmed',
    },
    deadlineAt,
  );
}

/**
 * Map an on-chain transfer (native or ERC-20, any direction) into the shared
 * enhanced-history shape so external deposits and wallet-to-wallet moves show
 * up beside app sends without an Escrow row.
 */
async function mapOnChainTransaction(transfer: OnChainTransfer, deadlineAt?: number) {
  const { chain, txHash, direction, tokenSymbol, amount, createdAt } = transfer;
  const type = direction === 'incoming' ? 'deposit' : 'token_transfer';
  let usdValue = 0;
  let kesValue = 0;
  let kesRate = 0;
  try {
    kesRate = await raceToDeadline(getConversionRateWithCaching(tokenSymbol), 0, deadlineAt);
    kesValue = amount * kesRate;
  } catch { /* Leave zero when no live quote exists — never invent a price. */ }
  try {
    const usdRate = await raceToDeadline(getUsdRate(tokenSymbol), 0, deadlineAt);
    if (usdRate > 0) usdValue = amount * usdRate;
  } catch { /* USD stays 0 when the quote provider is unavailable. */ }
  const ageMinutes = Math.floor((Date.now() - createdAt.getTime()) / (1000 * 60));
  const status = 'completed';
  const networkName = getNetworkDisplayName(chain);
  const explorerUrl = generateExplorerUrl(chain, txHash);
  const summary = direction === 'incoming'
    ? `Received ${amount} ${tokenSymbol} on ${networkName}`
    : `Sent ${amount} ${tokenSymbol} on ${networkName}`;
  // Direction is explicit for on-chain rows: the type alone cannot tell an
  // external deposit from an app send (both can be token_transfer).
  const impact: 'positive' | 'negative' | 'neutral' =
    direction === 'incoming' ? 'positive' : 'negative';
  return {
    id: `onchain:${chain}:${txHash}:${transfer.contractAddress || 'native'}:${direction}`,
    type,
    status,
    direction: getTransactionDirection(type, direction),
    token: {
      symbol: tokenSymbol,
      name: getTokenName(tokenSymbol),
      amount,
      decimals: getTokenDecimals(tokenSymbol),
    },
    values: {
      fiat: { amount: 0, currency: 'KES', formatted: '—' },
      usd: {
        amount: usdValue,
        formatted: usdValue > 0 ? `$${usdValue.toFixed(2)}` : 'Price unavailable',
        rate: amount ? usdValue / amount : 0,
      },
      kes: {
        amount: kesValue,
        formatted: kesValue > 0 ? `KES ${Math.round(kesValue).toLocaleString()}` : 'Price unavailable',
        rate: kesRate,
      },
    },
    blockchain: {
      chain,
      network: networkName,
      txHash,
      explorerUrl,
      explorerName: getExplorerName(chain),
    },
    portfolio: {
      impact,
      direction: impact === 'positive' ? '+' : impact === 'negative' ? '-' : '=',
      description: impact === 'positive'
        ? 'Added crypto to your portfolio'
        : 'Sent crypto from your portfolio',
    },
    timing: {
      createdAt,
      completedAt: createdAt,
      processingTimeSeconds: null,
      ageMinutes,
      formatted: {
        created: createdAt.toLocaleString(),
        completed: createdAt.toLocaleString(),
      },
    },
    references: {
      transactionId: `onchain:${txHash}`,
      recipient: direction === 'outgoing' ? transfer.toAddress : null,
      recipientAddress: direction === 'outgoing' ? transfer.toAddress : transfer.fromAddress,
      recipientPhone: null,
      recipientEmail: null,
      retryCount: 0,
    },
    dashboard: {
      priority: getTransactionPriority(status, ageMinutes),
      category: getTransactionCategory(type),
      statusColor: getStatusColor(status),
      icon: getTransactionIcon(type),
      summary,
    },
  };
}

/**
 * Enhanced transaction history for authenticated user with comprehensive details
 */
export const getTransactionHistory = async (req: Request, res: Response) => {
  try {
    // Make sure user is authenticated
    if (!req.user) {
      return res.status(401).json(standardResponse(
        false,
        'Authentication required',
        null,
        { code: 'AUTH_REQUIRED', message: 'You must be logged in to view your transaction history' }
      ));
    }

    const userId = req.user._id;
    
    // Pagination parameters
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 10;
    const skip = (page - 1) * limit;

    // Create cache key based on query parameters
    const cacheKey = `tx_history:${userId}:${page}:${limit}:${JSON.stringify(req.query)}`;
    
    // Check cache first (2 minute cache for transaction history). The
    // in-memory snapshot leads so a Redis outage costs nothing.
    const cachedHistory = memHistoryCached(cacheKey) ?? await getCachedData(cacheKey);
    if (cachedHistory) {
      return res.json(standardResponse(
        true,
        'Enhanced transaction history retrieved successfully (cached)',
        {
          ...cachedHistory,
          cached: true,
          cacheExpiry: new Date(Date.now() + 2 * 60 * 1000).toISOString()
        }
      ));
    }


    const walletAddress = (req.user as any)?.walletAddress;
    // Merge phases are fail-open by design; the deadline keeps a slow Alchemy
    // sweep or flaky BOT RPC from pushing the whole request past the client
    // timeout. The sweep starts now so it overlaps the Mongo/rate work below.
    const mergeDeadline = Date.now() + 7000;
    // Warm provider caches for the symbols most likely to appear on this page
    // so chain/escrow rows resolve prices instantly instead of racing the
    // merge deadline and degrading to "Price unavailable".
    const commonSymbols = ['USDC', 'USDT', 'XLM', 'SOL', 'TON', 'BOT', 'ETH', 'BTC', 'ARB', 'DAI'];
    const commonWarmDeadline = Date.now() + 3000;
    void Promise.all(commonSymbols.map(async (symbol) => {
      try { await raceToDeadline(getUsdRate(symbol), 0, commonWarmDeadline); } catch { /* best-effort */ }
      try { await raceToDeadline(getConversionRateWithCaching(symbol), 0, commonWarmDeadline); } catch { /* best-effort */ }
    }));
    const onchainPromise: Promise<OnChainTransfer[]> = walletAddress && /^0x[a-f0-9]{40}$/i.test(String(walletAddress))
      ? fetchOnChainTransfers(String(walletAddress)).catch(() => [])
      : Promise.resolve([]);
    // Stellar/Solana have their own wallet keys, so their ledger activity is
    // read separately. Testnet stays in the list while faucet testing is on.
    const chainActivityPromise: Promise<ChainActivity[]> = (async () => {
      try {
        return await fetchChainActivity({
          stellar: async (network) => (await resolveStellarAccount(req.user, network)).address,
          solana: async (network) => (await resolveSolanaAccount(req.user, network)).address,
          includeTestnet: process.env.TESTNET_FAUCET_BALANCES === 'true' || (process.env.NODE_ENV !== 'production' && process.env.TESTNET_FAUCET_BALANCES !== 'false'),
        });
      } catch {
        return [];
      }
    })();

    // Optional filters
    const { status, type, chain, tokenType, dateFrom, dateTo } = req.query;
    
    // Build query with optional filters
    const query: any = { userId };
    
    if (status) {
      query.status = status;
    }
    
    if (type) {
      query.type = type;
    }

    // Chain/token filters match top-level fields or metadata (direct transfers
    // store the symbol under metadata.tokenSymbol).
    if (chain) {
      query.$and = [...(query.$and || []), { $or: [{ chain }, { 'metadata.chain': chain }] }];
    }
    if (tokenType) {
      const symbol = String(tokenType).toUpperCase();
      query.$and = [
        ...(query.$and || []),
        { $or: [{ tokenType: symbol }, { 'metadata.tokenType': symbol }, { 'metadata.tokenSymbol': symbol }, { 'metadata.tokenSymbol': String(tokenType) }] },
      ];
    }
    
    if (dateFrom || dateTo) {
      query.createdAt = {};
      if (dateFrom) {
        query.createdAt.$gte = new Date(dateFrom as string);
      }
      if (dateTo) {
        query.createdAt.$lte = new Date(dateTo as string);
      }
    }

    // Get total count for pagination
    const totalTransactions = await Escrow.countDocuments(query);

    // Fetch transactions for user with pagination
    const transactions = await Escrow.find(query)
      .sort({ createdAt: -1 }) // Latest first
      .skip(skip)
      .limit(limit);


    // One quote per distinct symbol for the page: per-row lookups herd the
    // provider on a cold cache and repeat the unsupported-asset warning. The
    // warm-up gets 3s of the request budget; late quotes simply arrive on the
    // next poll (rows fall back to the placeholder rate meanwhile).
    const rateBySymbol = new Map<string, number>();
    const usdRateBySymbol = new Map<string, number>();
    const pageSymbols = [...new Set<string>(transactions.map((tx: any) => {
      const meta = tx.metadata || {};
      return String(meta.tokenType || meta.tokenSymbol || tx.tokenType || 'USDC').toUpperCase();
    }))];
    const rateWarmDeadline = Date.now() + 3000;
    await Promise.all(pageSymbols.map(async (symbol) => {
      try {
        const rate = await raceToDeadline(getConversionRateWithCaching(symbol), 0, rateWarmDeadline);
        if (rate > 0) rateBySymbol.set(symbol, rate);
      } catch (error) {
        console.warn(`Failed to get conversion rates: ${error}`);
      }
      try {
        const usdRate = await raceToDeadline(getUsdRate(symbol), 0, rateWarmDeadline);
        if (usdRate > 0) usdRateBySymbol.set(symbol, usdRate);
      } catch (error) {
        console.warn(`Failed to get USD rates: ${error}`);
      }
    }));

    // Enhanced formatting for response with comprehensive details and status validation
    const enhancedTransactions = await Promise.all(
      transactions.map(async (tx: any) => {
        // Validate and correct transaction status
        const validatedTx = await validateAndCorrectTransactionStatus(tx);
        
        const metadata = validatedTx.metadata || {};
        const tokenSymbol = metadata.tokenType || metadata.tokenSymbol || validatedTx.tokenType || 'USDC';
        const chainName = metadata.chain || validatedTx.chain || 'arbitrum';
        const cryptoAmount = typeof validatedTx.cryptoAmount === 'string' ? parseFloat(validatedTx.cryptoAmount) : validatedTx.cryptoAmount;
        
        // Page-level quote for the symbol; missing entries fall back like the
        // per-row catch did before (133.5 KES placeholder).
        const currentTokenRate = rateBySymbol.get(String(tokenSymbol).toUpperCase()) ?? 133.5;

        // Calculate USD value: stablecoins are 1:1, other tokens use the
        // warmed USD rate (falling back to a sane default for the majors).
        const warmedUsdRate = usdRateBySymbol.get(String(tokenSymbol).toUpperCase());
        const fallbackUsdRate = tokenSymbol === 'BTC' ? 50000 : tokenSymbol === 'ETH' ? 3000 : tokenSymbol === 'SOL' ? 150 : tokenSymbol === 'XLM' ? 0.1 : tokenSymbol === 'TON' ? 5 : 0;
        const usdValue = tokenSymbol === 'USDC' || tokenSymbol === 'USDT'
          ? cryptoAmount
          : cryptoAmount * (warmedUsdRate || fallbackUsdRate || 1);

        // Calculate KES value using current rates
        const kesValue = cryptoAmount * currentTokenRate;

        // Determine portfolio impact
        const portfolioImpact = getPortfolioImpact(validatedTx.type, validatedTx.status);
        
        // Generate block explorer URL
        const explorerUrl = validatedTx.cryptoTransactionHash ? 
          generateExplorerUrl(chainName, validatedTx.cryptoTransactionHash) : null;

        // Calculate transaction age and processing time
        const transactionAge = Math.floor((Date.now() - new Date(validatedTx.createdAt).getTime()) / (1000 * 60)); // minutes
        const processingTime = validatedTx.completedAt ? 
          Math.floor((new Date(validatedTx.completedAt).getTime() - new Date(validatedTx.createdAt).getTime()) / 1000) : null; // seconds

        // Enhanced transaction logging
        if (validatedTx.cryptoTransactionHash) {
          console.log(`- USD Value: $${usdValue.toFixed(2)}`);
          console.log(`- KES Value: KES ${kesValue.toFixed(2)}`);
          console.log(`- Status: ${validatedTx.status} - Impact: ${portfolioImpact}`);
          console.log(`- TX Hash: ${validatedTx.cryptoTransactionHash}`);
          console.log(`- Explorer: ${explorerUrl}`);
        }
        
        return {
          // Basic transaction info
          id: validatedTx.transactionId,
          type: validatedTx.type,
          status: validatedTx.status,
          direction: getTransactionDirection(validatedTx.type),
          
          // Token and amount details
          token: {
            symbol: tokenSymbol,
            name: getTokenName(tokenSymbol),
            amount: cryptoAmount,
            decimals: getTokenDecimals(tokenSymbol)
          },
          
          // Multi-currency values
          values: {
            fiat: {
              amount: validatedTx.amount,
              currency: 'KES',
              formatted: `KES ${validatedTx.amount?.toLocaleString() || '0'}`
            },
            usd: {
              amount: usdValue,
              formatted: usdValue > 0 ? `$${usdValue.toFixed(2)}` : 'Price unavailable',
              rate: cryptoAmount ? usdValue / cryptoAmount : 0 // USD per token
            },
            kes: {
              amount: kesValue,
              formatted: `KES ${kesValue.toLocaleString()}`,
              rate: currentTokenRate // KES per token
            }
          },
          
          // Blockchain details
          blockchain: {
            chain: chainName,
            network: getNetworkDisplayName(chainName),
            txHash: validatedTx.cryptoTransactionHash || null,
            explorerUrl: explorerUrl,
            explorerName: getExplorerName(chainName)
          },
          
          // Portfolio impact
          portfolio: {
            impact: portfolioImpact,
            direction: portfolioImpact === 'positive' ? '+' : portfolioImpact === 'negative' ? '-' : '=',
            description: getPortfolioDescription(validatedTx.type, validatedTx.status)
          },
          
          // Timestamps and timing
          timing: {
            createdAt: validatedTx.createdAt,
            completedAt: validatedTx.completedAt || null,
            processingTimeSeconds: processingTime,
            ageMinutes: transactionAge,
            formatted: {
              created: new Date(validatedTx.createdAt).toLocaleString(),
              completed: validatedTx.completedAt ? new Date(validatedTx.completedAt).toLocaleString() : null
            }
          },
          
          // Transaction IDs and references
          references: {
            transactionId: validatedTx.transactionId,
            recipient: validatedTx.recipientForDisplay || null,
            recipientAddress: validatedTx.recipientAddress || null,
            recipientPhone: validatedTx.recipientPhone || null,
            recipientEmail: validatedTx.recipientEmail || null,
            retryCount: validatedTx.retryCount || 0
          },
          
          // Additional metadata for dashboard
          dashboard: {
            priority: getTransactionPriority(validatedTx.status, transactionAge),
            category: getTransactionCategory(validatedTx.type),
            statusColor: getStatusColor(validatedTx.status),
            icon: getTransactionIcon(validatedTx.type),
            summary: generateTransactionSummary(validatedTx, tokenSymbol, chainName, usdValue, kesValue)
          }
        };
      })
    );

    // BOT transfers join the same history list so one screen shows every chain.
    // Only page 1 merges (newest-first), keeping legacy skip/limit pagination gap- and
    // duplicate-free; filters are applied to BOT records exactly like legacy ones.
    let botTransactions: any[] = [];
    let botCount = 0;
    try {
      const botRecords = await BotTransfer.find({ userId }).sort({ createdAt: -1 }).limit(200);
      for (const record of botRecords) {
        if (Date.now() > mergeDeadline) break;
        // Reconcile stale non-terminal rows only: fresh ones were just polled
        // (by this endpoint or the monitor), and the public BOT RPC is slow.
        const nonTerminal = record.userOpHash && !['confirmed', 'failed'].includes(record.status);
        if (!nonTerminal || Date.now() - new Date(record.updatedAt ?? 0).getTime() > 30_000) {
          try {
            // One stale reconcile reads the public BOT RPC (20s timeout); the
            // race releases the request at the merge deadline and lets the
            // reconcile finish in the background for the next poll.
            await Promise.race([
              reconcileBotTransfer(record),
              new Promise((resolve) => setTimeout(resolve, Math.max(0, mergeDeadline - Date.now()))),
            ]);
          } catch { /* Preserve ambiguous records for the next poll. */ }
        }
        try {
          const mapped = await mapBotTransaction(record, mergeDeadline);
          if (status && mapped.status !== status) continue;
          if (chain && mapped.blockchain.chain !== chain) continue;
          if (tokenType && String(mapped.token?.symbol || '').toUpperCase() !== String(tokenType).toUpperCase()) continue;
          if (type && mapped.type !== type) continue;
          if (dateFrom && new Date(mapped.timing.createdAt) < new Date(dateFrom as string)) continue;
          if (dateTo && new Date(mapped.timing.createdAt) > new Date(dateTo as string)) continue;
          botTransactions.push(mapped);
        } catch (mapError: any) {
          // One malformed legacy row must never blank the whole history list.
          console.error(`Failed to map BOT transfer ${record._id}:`, mapError?.message || mapError);
        }
      }
      botCount = botTransactions.length;
      if (page !== 1) botTransactions = [];
    } catch (error: any) {
      console.error('Failed to merge BOT payments into transaction history:', error.message);
    }

    // On-chain activity (native ETH + ERC-20 in/out) for the wallet address.
    // Escrow only records app-initiated sends; external deposits and direct
    // wallet moves only exist on-chain. Deduped against Escrow/BOT hashes so a
    // successful app send never appears twice. Page 1 only, like BOT.
    let onChainTransactions: any[] = [];
    let onChainCount = 0;
    try {
      if (walletAddress) {
        const [onChainTransfers, knownHashes] = await Promise.all([
          raceToDeadline(onchainPromise, [] as OnChainTransfer[], mergeDeadline),
          (async () => {
            const hashes = new Set<string>();
            const [escrowHashes, botHashes] = await Promise.all([
              Escrow.find({ userId, cryptoTransactionHash: { $exists: true, $ne: null } })
                .select('cryptoTransactionHash')
                .limit(500)
                .lean(),
              BotTransfer.find({ userId, transactionHash: { $exists: true, $ne: null } })
                .select('transactionHash')
                .limit(500)
                .lean(),
            ]);
            for (const row of escrowHashes) {
              if (row.cryptoTransactionHash) hashes.add(String(row.cryptoTransactionHash).toLowerCase());
            }
            for (const row of botHashes) {
              if (row.transactionHash) hashes.add(String(row.transactionHash).toLowerCase());
            }
            return hashes;
          })(),
        ]);
        for (const transfer of onChainTransfers) {
          if (knownHashes.has(transfer.txHash.toLowerCase())) continue;
          try {
            const mapped = await mapOnChainTransaction(transfer, mergeDeadline);
            if (status && mapped.status !== status) continue;
            if (chain && mapped.blockchain.chain !== chain) continue;
            if (tokenType && String(mapped.token?.symbol || '').toUpperCase() !== String(tokenType).toUpperCase()) continue;
            if (type && mapped.type !== type) continue;
            if (dateFrom && new Date(mapped.timing.createdAt) < new Date(dateFrom as string)) continue;
            if (dateTo && new Date(mapped.timing.createdAt) > new Date(dateTo as string)) continue;
            onChainTransactions.push(mapped);
          } catch (mapError: any) {
            console.error(`Failed to map on-chain transfer ${transfer.txHash}:`, mapError?.message || mapError);
          }
        }
        onChainCount = onChainTransactions.length;
        if (page !== 1) onChainTransactions = [];
      }
    } catch (error: any) {
      console.error('Failed to merge on-chain transfers into transaction history:', error.message);
    }

    // Stellar/Solana: app transfers recorded in the chain ledger plus activity
    // read straight from the chain (faucet credits, external payments). Hashes
    // already recorded by the app are skipped so a send never appears twice.
    let chainTransactions: any[] = [];
    let chainCount = 0;
    try {
      const [activity, records] = await Promise.all([
        raceToDeadline(chainActivityPromise, [] as ChainActivity[], mergeDeadline),
        ChainTransfer.find({ userId }).sort({ createdAt: -1 }).limit(25),
      ]);
      const knownHashes = new Set<string>();
      for (const record of records) {
        if (record.transactionHash) knownHashes.add(String(record.transactionHash).toLowerCase());
      }
      const matches = (mapped: any, record?: any) => {
        if (status && mapped.status !== status) return false;
        if (chain && mapped.blockchain.chain !== chain && record?.chain !== chain) return false;
        if (tokenType && String(mapped.token?.symbol || '').toUpperCase() !== String(tokenType).toUpperCase()) return false;
        if (type && mapped.type !== type) return false;
        if (dateFrom && new Date(mapped.timing.createdAt) < new Date(dateFrom as string)) return false;
        if (dateTo && new Date(mapped.timing.createdAt) > new Date(dateTo as string)) return false;
        return true;
      };
      const appRows: any[] = [];
      for (const record of records) {
        // A pending row older than the monitor's poll window is reconciled once
        // so the history does not show a stale "pending" forever.
        const nonTerminal = record.transactionHash && !['confirmed', 'failed'].includes(record.status);
        if (nonTerminal && Date.now() - new Date(record.updatedAt ?? 0).getTime() > 30_000) {
          try {
            await Promise.race([
              record.chain === 'stellar'
                ? reconcileStellarTransfer(record)
                : reconcileSolanaTransfer(record),
              new Promise((resolve) => setTimeout(resolve, Math.max(0, mergeDeadline - Date.now()))),
            ]);
          } catch { /* Keep the stored status for the next poll. */ }
        }
        try {
          const mapped = await mapChainTransfer(record, mergeDeadline);
          if (matches(mapped, record)) appRows.push(mapped);
        } catch (mapError: any) {
          console.error(`Failed to map ${record.chain} transfer ${record._id}:`, mapError?.message || mapError);
        }
      }
      const ledgerRows: any[] = [];
      for (const item of activity) {
        if (knownHashes.has(item.txHash.toLowerCase())) continue;
        try {
          const mapped = await mapChainActivity(item, mergeDeadline);
          if (matches(mapped)) ledgerRows.push(mapped);
        } catch (mapError: any) {
          console.error(`Failed to map ${item.chain} activity ${item.txHash}:`, mapError?.message || mapError);
        }
      }
      chainTransactions = [...appRows, ...ledgerRows];
      chainCount = chainTransactions.length;
      if (page !== 1) chainTransactions = [];
    } catch (error: any) {
      console.error('Failed to merge Stellar/Solana transfers into transaction history:', error.message);
    }

    // TON transfers join the same history list so one screen shows every chain.
    let tonTransactions: any[] = [];
    let tonCount = 0;
    try {
      const tonRecords = await TonTransfer.find({ userId }).sort({ createdAt: -1 }).limit(200);
      for (const record of tonRecords) {
        if (Date.now() > mergeDeadline) break;
        const nonTerminal = record.signedHash && !['confirmed', 'failed'].includes(record.status);
        if (!nonTerminal || Date.now() - new Date(record.updatedAt ?? 0).getTime() > 30_000) {
          try {
            await Promise.race([
              reconcileTonTransfer(record),
              new Promise((resolve) => setTimeout(resolve, Math.max(0, mergeDeadline - Date.now()))),
            ]);
          } catch { /* Preserve ambiguous records for the next poll. */ }
        }
        try {
          const mapped = await mapTonTransaction(record, mergeDeadline);
          if (status && mapped.status !== status) continue;
          if (chain && mapped.blockchain.chain !== chain) continue;
          if (tokenType && String(mapped.token?.symbol || '').toUpperCase() !== String(tokenType).toUpperCase()) continue;
          if (type && mapped.type !== type) continue;
          if (dateFrom && new Date(mapped.timing.createdAt) < new Date(dateFrom as string)) continue;
          if (dateTo && new Date(mapped.timing.createdAt) > new Date(dateTo as string)) continue;
          tonTransactions.push(mapped);
        } catch (mapError: any) {
          console.error(`Failed to map TON transfer ${record._id}:`, mapError?.message || mapError);
        }
      }
      tonCount = tonTransactions.length;
      if (page !== 1) tonTransactions = [];
    } catch (error: any) {
      console.error('Failed to merge TON payments into transaction history:', error.message);
    }

    const sortedRows = [...tonTransactions, ...chainTransactions, ...botTransactions, ...onChainTransactions, ...enhancedTransactions]
      .sort((a, b) => new Date(b.timing.createdAt).getTime() - new Date(a.timing.createdAt).getTime());
    // One row per id: a batched on-chain transaction emits several transfer
    // events under the same hash/contract/direction, and append-style client
    // merges assume unique keys. Sum the legs instead of rendering duplicate
    // React keys or dropping a payment from the total.
    const byId = new Map<string, any>();
    const mergedTransactions: any[] = [];
    for (const row of sortedRows) {
      if (!row?.id) {
        mergedTransactions.push(row);
        continue;
      }
      const existing = byId.get(row.id);
      if (!existing) {
        byId.set(row.id, row);
        mergedTransactions.push(row);
        continue;
      }
      const add = Number(row?.token?.amount) || 0;
      if (add > 0 && existing.token) {
        const amount = (Number(existing.token.amount) || 0) + add;
        existing.token.amount = Math.round(amount * 1e6) / 1e6;
        const usd = Number(existing.values?.usd?.amount) + Number(row?.values?.usd?.amount || 0);
        if (existing.values?.usd && usd > 0) {
          existing.values.usd.amount = usd;
          existing.values.usd.formatted = `$${usd.toFixed(2)}`;
        }
        const kes = Number(existing.values?.kes?.amount) + Number(row?.values?.kes?.amount || 0);
        if (existing.values?.kes && kes > 0) {
          existing.values.kes.amount = kes;
          existing.values.kes.formatted = `KES ${Math.round(kes).toLocaleString()}`;
        }
      }
    }
    const mergedTotal = totalTransactions + botCount + onChainCount + chainCount + tonCount - (sortedRows.length - mergedTransactions.length);
    const mergedPages = Math.max(1, Math.ceil(mergedTotal / limit));

    const responseData = {
      transactions: mergedTransactions,
      summary: {
        total: mergedTotal,
        page,
        limit,
        pages: mergedPages,
        hasNext: page < mergedPages,
        hasPrev: page > 1,
        filters: {
          status: status || null,
          type: type || null,
          chain: chain || null,
          tokenType: tokenType || null,
          dateFrom: dateFrom || null,
          dateTo: dateTo || null
        }
      },
      // Additional dashboard insights
      insights: await generatePortfolioInsights(mergedTransactions, req.user)
    };

    // Cache the result for 2 minutes
    await setCachedData(cacheKey, responseData, 120);
    memHistoryStore(cacheKey, responseData);

    return res.json(standardResponse(
      true,
      'Enhanced transaction history retrieved successfully',
      responseData
    ));
  } catch (error) {
    return handleError(error, res, 'Failed to retrieve enhanced transaction history');
  }
};

/**
 * Get enhanced transaction details by ID
 */
export const getTransactionById = async (req: Request, res: Response) => {
  try {
    // Make sure user is authenticated
    if (!req.user) {
      return res.status(401).json(standardResponse(
        false,
        'Authentication required',
        null,
        { code: 'AUTH_REQUIRED', message: 'You must be logged in to view transaction details' }
      ));
    }

    const userId = req.user._id;
    const id = String(req.params.id);


    // Find transaction that belongs to the user
    const transaction = await Escrow.findOne({
      $and: [
        { userId },
        {
          $or: [
            { _id: mongoose.isValidObjectId(id) ? id : null },
            { transactionId: id }
          ]
        }
      ]
    });

    if (!transaction) {
      return res.status(404).json(standardResponse(
        false,
        'Transaction not found',
        null,
        { code: 'TRANSACTION_NOT_FOUND', message: 'Transaction with the provided ID does not exist or does not belong to you' }
      ));
    }

    // Enhanced transaction details with comprehensive information
    const metadata = (transaction as any).metadata || {};
    const tokenSymbol = metadata.tokenType || 'USDC';
    const chainName = metadata.chain || 'celo';
    const cryptoAmount = typeof transaction.cryptoAmount === 'string' ? 
      parseFloat(transaction.cryptoAmount) : transaction.cryptoAmount;
    
    // Get current conversion rates
    let currentUsdcRate = 133.5;
    let currentTokenRate = 133.5;
    try {
      currentUsdcRate = await getConversionRateWithCaching('USDC');
      if (tokenSymbol !== 'USDC') {
        currentTokenRate = await getConversionRateWithCaching(tokenSymbol);
      } else {
        currentTokenRate = currentUsdcRate;
      }
    } catch (error) {
      console.warn(`Failed to get conversion rates for transaction details: ${error}`);
    }

    // Calculate values
    let currentUsdRate = 1;
    try {
      currentUsdRate = await getUsdRate(tokenSymbol);
      if (!currentUsdRate) {
        currentUsdRate = tokenSymbol === 'BTC' ? 50000 : tokenSymbol === 'ETH' ? 3000 : tokenSymbol === 'SOL' ? 150 : tokenSymbol === 'XLM' ? 0.1 : tokenSymbol === 'TON' ? 5 : tokenSymbol === 'USDC' || tokenSymbol === 'USDT' ? 1 : 0;
      }
    } catch {
      currentUsdRate = tokenSymbol === 'USDC' || tokenSymbol === 'USDT' ? 1 : 0;
    }
    const usdValue = (tokenSymbol === 'USDC' || tokenSymbol === 'USDT')
      ? cryptoAmount
      : cryptoAmount * currentUsdRate;
    const kesValue = cryptoAmount * currentTokenRate;

    // Enhanced transaction logging for details view
    console.log(`Enhanced Transaction Details: ${id}`);
    console.log(`- Type: ${transaction.type} | Status: ${transaction.status}`);
    console.log(`- Values: $${usdValue.toFixed(2)} USD | KES ${kesValue.toFixed(2)}`);
    if (transaction.cryptoTransactionHash) {
      console.log(`- TX Hash: ${transaction.cryptoTransactionHash}`);
      console.log(`- Explorer: ${generateExplorerUrl(chainName, transaction.cryptoTransactionHash)}`);
    }

    const portfolioImpact = getPortfolioImpact(transaction.type, transaction.status);
    const explorerUrl = transaction.cryptoTransactionHash ? 
      generateExplorerUrl(chainName, transaction.cryptoTransactionHash) : null;

    const enhancedTransaction = {
      // Basic information
      id: transaction.transactionId,
      type: transaction.type,
      status: transaction.status,
      
      // Detailed token information
      token: {
        symbol: tokenSymbol,
        name: getTokenName(tokenSymbol),
        amount: cryptoAmount,
        decimals: getTokenDecimals(tokenSymbol),
        contractAddress: getTokenContractAddress(tokenSymbol, chainName)
      },
      
      // Comprehensive value breakdown
      values: {
        fiat: {
          amount: transaction.amount,
          currency: 'KES',
          formatted: `KES ${transaction.amount?.toLocaleString() || '0'}`,
          historicalRate: metadata.conversionRate || null
        },
        usd: {
          amount: usdValue,
          formatted: usdValue > 0 ? `$${usdValue.toFixed(2)}` : 'Price unavailable',
          rate: cryptoAmount ? usdValue / cryptoAmount : 0,
          currentRate: tokenSymbol === 'USDC' ? 1 : (usdValue / cryptoAmount)
        },
        kes: {
          amount: kesValue,
          formatted: `KES ${kesValue.toLocaleString()}`,
          rate: currentTokenRate,
          currentRate: currentTokenRate,
          historicalRate: metadata.conversionRate || null
        }
      },
      
      // Complete blockchain details
      blockchain: {
        chain: chainName,
        network: getNetworkDisplayName(chainName),
        txHash: transaction.cryptoTransactionHash || null,
        explorerUrl: explorerUrl,
        explorerName: getExplorerName(chainName),
        blockNumber: metadata.blockNumber || null,
        gasUsed: metadata.gasUsed || null,
        gasFee: metadata.gasFee || null
      },
      
      // Portfolio impact analysis
      portfolio: {
        impact: portfolioImpact,
        direction: portfolioImpact === 'positive' ? '+' : portfolioImpact === 'negative' ? '-' : '=',
        description: getPortfolioDescription(transaction.type, transaction.status),
        category: getTransactionCategory(transaction.type)
      },
      
      // Comprehensive timing information
      timing: {
        createdAt: transaction.createdAt,
        completedAt: transaction.completedAt || null,
        processingTimeSeconds: transaction.completedAt ? 
          Math.floor((new Date(transaction.completedAt).getTime() - new Date(transaction.createdAt).getTime()) / 1000) : null,
        ageMinutes: Math.floor((Date.now() - new Date(transaction.createdAt).getTime()) / (1000 * 60)),
        formatted: {
          created: new Date(transaction.createdAt).toLocaleString(),
          completed: transaction.completedAt ? new Date(transaction.completedAt).toLocaleString() : null
        }
      },
      
      // All transaction references
      references: {
        transactionId: transaction.transactionId,
        mpesaTransactionId: transaction.mpesaTransactionId || null,
        cryptoTransactionHash: transaction.cryptoTransactionHash || null,
        retryCount: transaction.retryCount || 0,
        lastRetryAt: transaction.lastRetryAt || null
      },
      
      // Complete metadata
      metadata: {
        ...metadata,
        estimatedValue: `$${usdValue.toFixed(2)} USD`,
        currentEstimatedValue: `$${usdValue.toFixed(2)} USD`,
        kesEstimatedValue: `KES ${kesValue.toFixed(2)}`,
        platformFee: metadata.platformFee || null,
        userBalanceAtTime: metadata.userCryptoBalanceAtTime || null
      },
      
      // Dashboard visualization data
      dashboard: {
        priority: getTransactionPriority(transaction.status, Math.floor((Date.now() - new Date(transaction.createdAt).getTime()) / (1000 * 60))),
        statusColor: getStatusColor(transaction.status),
        icon: getTransactionIcon(transaction.type),
        progressPercentage: getTransactionProgress(transaction.status),
        actionItems: getActionItems(transaction),
        summary: generateTransactionSummary(transaction, tokenSymbol, chainName, usdValue, kesValue)
      }
    };

    return res.json(standardResponse(
      true,
      'Enhanced transaction details retrieved successfully',
      { transaction: enhancedTransaction }
    ));
  } catch (error) {
    return handleError(error, res, 'Failed to retrieve enhanced transaction details');
  }
};

/**
 * Generate blockchain explorer URL based on chain and transaction hash
 */
function generateExplorerUrl(chain: string, txHash: string): string {
  const explorers: {[key: string]: string} = {
    'celo': 'https://explorer.celo.org/mainnet/tx/',
    'polygon': 'https://polygonscan.com/tx/',
    'arbitrum': 'https://arbiscan.io/tx/',
    'base': 'https://basescan.org/tx/',
    'optimism': 'https://optimistic.etherscan.io/tx/',
    'ethereum': 'https://etherscan.io/tx/',
    'binance': 'https://bscscan.com/tx/',
    'bnb': 'https://bscscan.com/tx/',
    'avalanche': 'https://snowtrace.io/tx/',
    'fantom': 'https://ftmscan.com/tx/',
    'gnosis': 'https://gnosisscan.io/tx/',
    'scroll': 'https://scrollscan.com/tx/',
    'moonbeam': 'https://moonbeam.moonscan.io/tx/',
    'fuse': 'https://explorer.fuse.io/tx/',
    'aurora': 'https://explorer.aurora.dev/tx/',
    'lisk': 'https://blockscout.lisk.com/tx/',
    'somnia': 'https://somniascan.io/tx/'
  };
  
  const baseUrl = explorers[chain.toLowerCase()] || explorers['celo']; // Default to Celo if chain not found
  return `${baseUrl}${txHash}`;
}

/**
 * Helper functions for enhanced transaction data
 */
function getTokenName(symbol: string): string {
  const tokenNames: {[key: string]: string} = {
    'USDC': 'USD Coin',
    'USDT': 'Tether USD',
    'BTC': 'Bitcoin',
    'ETH': 'Ethereum',
    'WETH': 'Wrapped Ethereum',
    'WBTC': 'Wrapped Bitcoin',
    'DAI': 'Dai Stablecoin',
    'CELO': 'Celo',
    'BOT': 'BOT Coin',
    'WBOT': 'Wrapped BOT'
  };
  return tokenNames[symbol] || symbol;
}

function getTokenDecimals(symbol: string): number {
  const tokenDecimals: {[key: string]: number} = {
    'USDC': 6,
    'USDT': 6,
    'BTC': 8,
    'ETH': 18,
    'WETH': 18,
    'WBTC': 8,
    'DAI': 18,
    'CELO': 18,
    'BOT': 18,
    'WBOT': 18,
    'ARB': 18
  };
  return tokenDecimals[symbol] || 18;
}

function getTokenContractAddress(symbol: string, chain: string): string | null {
  // This would typically come from your token configuration
  // Return null for now, but you can implement based on your token config
  return null;
}

function getNetworkDisplayName(chain: string): string {
  const networkNames: {[key: string]: string} = {
    'celo': 'Celo Mainnet',
    'polygon': 'Polygon',
    'arbitrum': 'Arbitrum One',
    'base': 'Base',
    'optimism': 'Optimism',
    'ethereum': 'Ethereum Mainnet',
    'bnb': 'BNB Smart Chain',
    'avalanche': 'Avalanche C-Chain',
    'fantom': 'Fantom Opera',
    'gnosis': 'Gnosis Chain',
    'scroll': 'Scroll',
    'moonbeam': 'Moonbeam',
    'fuse': 'Fuse Network',
    'aurora': 'Aurora',
    'lisk': 'Lisk',
    'somnia': 'Somnia'
  };
  return networkNames[chain] || chain;
}

function getExplorerName(chain: string): string {
  const explorerNames: {[key: string]: string} = {
    'celo': 'Celo Explorer',
    'polygon': 'PolygonScan',
    'arbitrum': 'Arbiscan',
    'base': 'BaseScan',
    'optimism': 'Optimism Explorer',
    'ethereum': 'Etherscan',
    'bnb': 'BscScan',
    'avalanche': 'SnowTrace',
    'fantom': 'FtmScan',
    'gnosis': 'GnosisScan',
    'scroll': 'ScrollScan',
    'moonbeam': 'Moonscan',
    'fuse': 'Fuse Explorer',
    'aurora': 'Aurora Explorer',
    'lisk': 'Lisk Explorer',
    'somnia': 'Somnia Explorer'
  };
  return explorerNames[chain] || 'Block Explorer';
}

function getPortfolioImpact(transactionType: string, status: string): 'positive' | 'negative' | 'neutral' {
  if (status === 'failed' || status === 'error') return 'neutral';
  
  switch (transactionType) {
    case 'fiat_to_crypto':
      return 'positive'; // Adding crypto to portfolio
    case 'crypto_to_fiat':
    case 'crypto_to_paybill':
    case 'crypto_to_till':
      return 'negative'; // Removing crypto from portfolio
    default:
      return 'neutral';
  }
}

function getPortfolioDescription(transactionType: string, status: string): string {
  if (status === 'failed' || status === 'error') return 'No impact on portfolio';
  
  switch (transactionType) {
    case 'fiat_to_crypto':
      return 'Added crypto to your portfolio';
    case 'crypto_to_fiat':
      return 'Converted crypto to cash';
    case 'crypto_to_paybill':
      return 'Used crypto for paybill payment';
    case 'crypto_to_till':
      return 'Used crypto for till payment';
    default:
      return 'Portfolio transaction';
  }
}

function getTransactionCategory(transactionType: string): string {
  const categories: {[key: string]: string} = {
    'fiat_to_crypto': 'Buy Crypto',
    'crypto_to_fiat': 'Sell Crypto',
    'crypto_to_paybill': 'Pay Bills',
    'crypto_to_till': 'Merchant Payment',
    'token_transfer': 'Transfer',
    'deposit': 'Deposit',
    'withdrawal': 'Withdrawal'
  };
  return categories[transactionType] || 'Transaction';
}

function getStatusColor(status: string): string {
  const colors: {[key: string]: string} = {
    'completed': '#10B981', // Green
    'pending': '#F59E0B',   // Amber
    'failed': '#EF4444',    // Red
    'error': '#EF4444',     // Red
    'reserved': '#6B7280'   // Gray
  };
  return colors[status] || '#6B7280';
}

function getTransactionIcon(transactionType: string): string {
  const icons: {[key: string]: string} = {
    'fiat_to_crypto': '💳→🪙',
    'crypto_to_fiat': '🪙→💰',
    'crypto_to_paybill': '🪙→🧾',
    'crypto_to_till': '🪙→🏪',
    'token_transfer': '↔️',
    'deposit': '⬇️',
    'withdrawal': '⬆️'
  };
  return icons[transactionType] || '💫';
}

function getTransactionPriority(status: string, ageMinutes: number): 'high' | 'medium' | 'low' {
  if (status === 'failed' || status === 'error') return 'high';
  if (status === 'pending' && ageMinutes > 10) return 'medium';
  return 'low';
}

function getTransactionProgress(status: string): number {
  const progress: {[key: string]: number} = {
    'pending': 30,
    'reserved': 60,
    'completed': 100,
    'failed': 0,
    'error': 0
  };
  return progress[status] || 0;
}

function getActionItems(transaction: any): string[] {
  const items: string[] = [];
  
  if (transaction.status === 'failed' || transaction.status === 'error') {
    items.push('Contact support for assistance');
  }
  
  if (transaction.status === 'pending' && !transaction.cryptoTransactionHash) {
    items.push('Waiting for blockchain confirmation');
  }
  
  if (transaction.cryptoTransactionHash) {
    items.push('View on blockchain explorer');
  }
  
  return items;
}

function generateTransactionSummary(
  transaction: any, 
  tokenSymbol: string, 
  chainName: string, 
  usdValue: number, 
  kesValue: number
): string {
  const amount = typeof transaction.cryptoAmount === 'string' ? 
    parseFloat(transaction.cryptoAmount) : transaction.cryptoAmount;
  
  const typeDescriptions: {[key: string]: string} = {
    'fiat_to_crypto': `Bought ${amount} ${tokenSymbol} ($${usdValue.toFixed(2)}) on ${chainName}`,
    'crypto_to_fiat': `Sold ${amount} ${tokenSymbol} for KES ${kesValue.toFixed(2)}`,
    'crypto_to_paybill': `Paid ${amount} ${tokenSymbol} to paybill`,
    'crypto_to_till': `Paid ${amount} ${tokenSymbol} to till`
  };
  
  return typeDescriptions[transaction.type] || `${transaction.type} transaction`;
}

async function generatePortfolioInsights(transactions: any[], user: any): Promise<any> {
  const insights = {
    totalTransactions: transactions.length,
    completedTransactions: transactions.filter(tx => tx.status === 'completed').length,
    pendingTransactions: transactions.filter(tx => tx.status === 'pending').length,
    failedTransactions: transactions.filter(tx => tx.status === 'failed' || tx.status === 'error').length,
    totalVolume: {
      usd: 0,
      kes: 0
    },
    mostUsedChain: '',
    mostUsedToken: '',
    averageTransactionSize: 0,
    recentActivity: {
      last24h: 0,
      last7d: 0,
      last30d: 0
    }
  };

  // Calculate volumes and find most used
  const chainCount: {[key: string]: number} = {};
  const tokenCount: {[key: string]: number} = {};
  let totalUsdVolume = 0;
  let totalKesVolume = 0;

  transactions.forEach(tx => {
    if (tx.status === 'completed') {
      totalUsdVolume += tx.values.usd.amount || 0;
      totalKesVolume += tx.values.kes.amount || 0;
      
      const chain = tx.blockchain.chain;
      const token = tx.token.symbol;
      
      chainCount[chain] = (chainCount[chain] || 0) + 1;
      tokenCount[token] = (tokenCount[token] || 0) + 1;
    }

    // Count recent activity
    const ageHours = tx.timing.ageMinutes / 60;
    if (ageHours <= 24) insights.recentActivity.last24h++;
    if (ageHours <= 168) insights.recentActivity.last7d++; // 7 days
    if (ageHours <= 720) insights.recentActivity.last30d++; // 30 days
  });

  insights.totalVolume.usd = totalUsdVolume;
  insights.totalVolume.kes = totalKesVolume;
  insights.mostUsedChain = Object.keys(chainCount).reduce((a, b) => chainCount[a] > chainCount[b] ? a : b, '');
  insights.mostUsedToken = Object.keys(tokenCount).reduce((a, b) => tokenCount[a] > tokenCount[b] ? a : b, '');
  insights.averageTransactionSize = insights.completedTransactions > 0 ? totalUsdVolume / insights.completedTransactions : 0;

  return insights;
} 

/**
 * Get ALL transactions across the platform (admin/analytics endpoint)
 */
export const getAllTransactions = async (req: Request, res: Response) => {
  try {
    // Check if user is admin or has appropriate permissions
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json(standardResponse(
        false,
        'Admin access required',
        null,
        { code: 'ADMIN_ACCESS_REQUIRED', message: 'Only administrators can access all transactions' }
      ));
    }

    console.log('=== FETCHING ALL PLATFORM TRANSACTIONS ===');

    // Enhanced pagination and filtering
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const skip = (page - 1) * limit;

    // Comprehensive filters
    const { 
      status, 
      type, 
      chain, 
      tokenType, 
      dateFrom, 
      dateTo,
      userId,
      minAmount,
      maxAmount,
      hasTransactionHash,
      hasMpesaId
    } = req.query;
    
    // Build advanced query
    const query: any = {};
    
    if (status) query.status = status;
    if (type) query.type = type;
    if (chain) query.chain = chain;
    if (tokenType) query.tokenType = tokenType;
    if (userId) query.userId = userId;
    if (hasTransactionHash === 'true') query.cryptoTransactionHash = { $exists: true, $ne: null };
    if (hasMpesaId === 'true') query.mpesaTransactionId = { $exists: true, $ne: null };
    
    // Date range filtering
    if (dateFrom || dateTo) {
      query.createdAt = {};
      if (dateFrom) query.createdAt.$gte = new Date(dateFrom as string);
      if (dateTo) query.createdAt.$lte = new Date(dateTo as string);
    }
    
    // Amount range filtering
    if (minAmount || maxAmount) {
      query.amount = {};
      if (minAmount) query.amount.$gte = parseFloat(minAmount as string);
      if (maxAmount) query.amount.$lte = parseFloat(maxAmount as string);
    }

    // Get total count
    const totalTransactions = await Escrow.countDocuments(query);

    // Fetch transactions with enhanced sorting
    const transactions = await Escrow.find(query)
      .sort({ createdAt: -1, amount: -1 })
      .skip(skip)
      .limit(limit)
      .populate('userId', 'phoneNumber email walletAddress');

    console.log(`Found ${transactions.length} transactions out of ${totalTransactions} total`);

    // Enhanced formatting with comprehensive details
    const enhancedTransactions = await Promise.all(
      transactions.map(async (tx: any) => {
        const metadata = tx.metadata || {};
        const tokenSymbol = metadata.tokenType || tx.tokenType || 'USDC';
        const chainName = metadata.chain || tx.chain || 'arbitrum';
        const cryptoAmount = typeof tx.cryptoAmount === 'string' ? parseFloat(tx.cryptoAmount) : tx.cryptoAmount;
        
        // Get conversion rates
        let currentUsdcRate = 133.5;
        let currentTokenRate = 133.5;
        try {
          currentUsdcRate = await getConversionRateWithCaching('USDC');
          if (tokenSymbol !== 'USDC') {
            currentTokenRate = await getConversionRateWithCaching(tokenSymbol);
          } else {
            currentTokenRate = currentUsdcRate;
          }
        } catch (error) {
          console.warn(`Failed to get conversion rates: ${error}`);
        }

        // Calculate values
        const usdValue = tokenSymbol === 'USDC' ? cryptoAmount : 
                        tokenSymbol === 'USDT' ? cryptoAmount :
                        cryptoAmount * (tokenSymbol === 'BTC' ? 50000 : 
                                      tokenSymbol === 'ETH' ? 3000 : 1);
        const kesValue = cryptoAmount * currentTokenRate;

        // Generate explorer URL
        const explorerUrl = tx.cryptoTransactionHash ? 
          generateExplorerUrl(chainName, tx.cryptoTransactionHash) : null;

        // Calculate timing metrics
        const transactionAge = Math.floor((Date.now() - new Date(tx.createdAt).getTime()) / (1000 * 60));
        const processingTime = tx.completedAt ? 
          Math.floor((new Date(tx.completedAt).getTime() - new Date(tx.createdAt).getTime()) / 1000) : null;

        return {
          // Core transaction data
          id: tx.transactionId,
          type: tx.type,
          status: tx.status,
          amount: tx.amount,
          
          // Token details
          token: {
            symbol: tokenSymbol,
            name: getTokenName(tokenSymbol),
            amount: cryptoAmount,
            decimals: getTokenDecimals(tokenSymbol)
          },
          
          // Multi-currency values
          values: {
            fiat: {
              amount: tx.amount,
              currency: 'KES',
              formatted: `KES ${tx.amount?.toLocaleString() || '0'}`
            },
            usd: {
              amount: usdValue,
              formatted: `$${usdValue.toFixed(2)}`
            },
            kes: {
              amount: kesValue,
              formatted: `KES ${kesValue.toLocaleString()}`
            }
          },
          
          // Blockchain details
          blockchain: {
            chain: chainName,
            network: getNetworkDisplayName(chainName),
            txHash: tx.cryptoTransactionHash || null,
            explorerUrl: explorerUrl,
            explorerName: getExplorerName(chainName)
          },
          
          // User details
          user: {
            id: tx.userId?._id || tx.userId,
            phone: tx.userId?.phoneNumber || 'Unknown',
            email: tx.userId?.email || 'Unknown',
            wallet: tx.userId?.walletAddress || 'Unknown'
          },
          
          // M-Pesa details
          mpesa: {
            transactionId: tx.mpesaTransactionId || null,
            receiptNumber: tx.mpesaReceiptNumber || null,
            paybillNumber: tx.paybillNumber || null,
            tillNumber: tx.tillNumber || null,
            accountNumber: tx.accountNumber || null
          },
          
          // Timing
          timing: {
            createdAt: tx.createdAt,
            completedAt: tx.completedAt || null,
            processingTimeSeconds: processingTime,
            ageMinutes: transactionAge,
            formatted: {
              created: new Date(tx.createdAt).toLocaleString(),
              completed: tx.completedAt ? new Date(tx.completedAt).toLocaleString() : null
            }
          },
          
          // References
          references: {
            transactionId: tx.transactionId,
            retryCount: tx.retryCount || 0,
            lastRetryAt: tx.lastRetryAt || null
          },
          
          // Dashboard data
          dashboard: {
            priority: getTransactionPriority(tx.status, transactionAge),
            category: getTransactionCategory(tx.type),
            statusColor: getStatusColor(tx.status),
            icon: getTransactionIcon(tx.type),
            summary: generateTransactionSummary(tx, tokenSymbol, chainName, usdValue, kesValue)
          }
        };
      })
    );

    return res.json(standardResponse(
      true,
      'All platform transactions retrieved successfully',
      {
        transactions: enhancedTransactions,
        summary: {
          total: totalTransactions,
          page,
          limit,
          pages: Math.ceil(totalTransactions / limit),
          filters: {
            status: status || null,
            type: type || null,
            chain: chain || null,
            tokenType: tokenType || null,
            dateFrom: dateFrom || null,
            dateTo: dateTo || null,
            userId: userId || null,
            minAmount: minAmount || null,
            maxAmount: maxAmount || null,
            hasTransactionHash: hasTransactionHash || null,
            hasMpesaId: hasMpesaId || null
          }
        },
        analytics: {
          totalVolume: enhancedTransactions.reduce((sum, tx) => sum + tx.amount, 0),
          totalCryptoVolume: enhancedTransactions.reduce((sum, tx) => sum + tx.token.amount, 0),
          averageTransactionSize: enhancedTransactions.length > 0 ? 
            enhancedTransactions.reduce((sum, tx) => sum + tx.amount, 0) / enhancedTransactions.length : 0,
          statusDistribution: enhancedTransactions.reduce((acc, tx) => {
            acc[tx.status] = (acc[tx.status] || 0) + 1;
            return acc;
          }, {} as Record<string, number>),
          chainDistribution: enhancedTransactions.reduce((acc, tx) => {
            acc[tx.blockchain.chain] = (acc[tx.blockchain.chain] || 0) + 1;
            return acc;
          }, {} as Record<string, number>)
        }
      }
    ));
  } catch (error) {
    return handleError(error, res, 'Failed to retrieve all platform transactions');
  }
};

/**
 * Get ALL onchain transactions across all chains (blockchain transactions only)
 */
export const getOnchainTransactions = async (req: Request, res: Response) => {
  try {
    // Check if user is admin or has appropriate permissions
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json(standardResponse(
        false,
        'Admin access required',
        null,
        { code: 'ADMIN_ACCESS_REQUIRED', message: 'Only administrators can access onchain transactions' }
      ));
    }

    console.log('=== FETCHING ALL ONCHAIN TRANSACTIONS ===');

    // Enhanced pagination and filtering
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const skip = (page - 1) * limit;

    // Comprehensive filters for onchain transactions
    const { 
      chain, 
      tokenType, 
      dateFrom, 
      dateTo,
      userId,
      minAmount,
      maxAmount,
      status,
      hasTransactionHash
    } = req.query;
    
    // Build query - only transactions with blockchain hashes
    const query: any = { 
      cryptoTransactionHash: { $exists: true, $ne: null }
    };
    
    if (chain) query.chain = chain;
    if (tokenType) query.tokenType = tokenType;
    if (userId) query.userId = userId;
    if (status) query.status = status;
    
    // Date range filtering
    if (dateFrom || dateTo) {
      query.createdAt = {};
      if (dateFrom) query.createdAt.$gte = new Date(dateFrom as string);
      if (dateTo) query.createdAt.$lte = new Date(dateTo as string);
    }
    
    // Amount range filtering
    if (minAmount || maxAmount) {
      query.amount = {};
      if (minAmount) query.amount.$gte = parseFloat(minAmount as string);
      if (maxAmount) query.amount.$lte = parseFloat(maxAmount as string);
    }

    // Get total count
    const totalTransactions = await Escrow.countDocuments(query);

    // Fetch onchain transactions with enhanced sorting
    const transactions = await Escrow.find(query)
      .sort({ createdAt: -1, amount: -1 })
      .skip(skip)
      .limit(limit)
      .populate('userId', 'phoneNumber email walletAddress');

    console.log(`Found ${transactions.length} onchain transactions out of ${totalTransactions} total`);

    // Enhanced formatting with blockchain-specific details
    const enhancedTransactions = await Promise.all(
      transactions.map(async (tx: any) => {
        const metadata = tx.metadata || {};
        const tokenSymbol = metadata.tokenType || tx.tokenType || 'USDC';
        const chainName = metadata.chain || tx.chain || 'arbitrum';
        const cryptoAmount = typeof tx.cryptoAmount === 'string' ? parseFloat(tx.cryptoAmount) : tx.cryptoAmount;
        
        // Get conversion rates
        let currentUsdcRate = 133.5;
        let currentTokenRate = 133.5;
        try {
          currentUsdcRate = await getConversionRateWithCaching('USDC');
          if (tokenSymbol !== 'USDC') {
            currentTokenRate = await getConversionRateWithCaching(tokenSymbol);
          } else {
            currentTokenRate = currentUsdcRate;
          }
        } catch (error) {
          console.warn(`Failed to get conversion rates: ${error}`);
        }

        // Calculate values
        const usdValue = tokenSymbol === 'USDC' ? cryptoAmount : 
                        tokenSymbol === 'USDT' ? cryptoAmount :
                        cryptoAmount * (tokenSymbol === 'BTC' ? 50000 : 
                                      tokenSymbol === 'ETH' ? 3000 : 1);
        const kesValue = cryptoAmount * currentTokenRate;

        // Generate explorer URL
        const explorerUrl = generateExplorerUrl(chainName, tx.cryptoTransactionHash);

        // Calculate timing metrics
        const transactionAge = Math.floor((Date.now() - new Date(tx.createdAt).getTime()) / (1000 * 60));
        const processingTime = tx.completedAt ? 
          Math.floor((new Date(tx.completedAt).getTime() - new Date(tx.createdAt).getTime()) / 1000) : null;

        // Get blockchain confirmation status
        const confirmationStatus = getConfirmationStatus(tx.status, tx.cryptoTransactionHash);

        return {
          // Core transaction data
          id: tx.transactionId,
          type: tx.type,
          status: tx.status,
          amount: tx.amount,
          
          // Token details
          token: {
            symbol: tokenSymbol,
            name: getTokenName(tokenSymbol),
            amount: cryptoAmount,
            decimals: getTokenDecimals(tokenSymbol)
          },
          
          // Multi-currency values
          values: {
            fiat: {
              amount: tx.amount,
              currency: 'KES',
              formatted: `KES ${tx.amount?.toLocaleString() || '0'}`
            },
            usd: {
              amount: usdValue,
              formatted: `$${usdValue.toFixed(2)}`
            },
            kes: {
              amount: kesValue,
              formatted: `KES ${kesValue.toLocaleString()}`
            }
          },
          
          // Enhanced blockchain details
          blockchain: {
            chain: chainName,
            network: getNetworkDisplayName(chainName),
            txHash: tx.cryptoTransactionHash,
            explorerUrl: explorerUrl,
            explorerName: getExplorerName(chainName),
            confirmationStatus: confirmationStatus.status,
            confirmations: confirmationStatus.confirmations,
            isConfirmed: confirmationStatus.isConfirmed,
            networkFee: tx.networkFee || null,
            gasUsed: tx.gasUsed || null,
            gasPrice: tx.gasPrice || null
          },
          
          // User details
          user: {
            id: tx.userId?._id || tx.userId,
            phone: tx.userId?.phoneNumber || 'Unknown',
            email: tx.userId?.email || 'Unknown',
            wallet: tx.userId?.walletAddress || 'Unknown'
          },
          
          // Timing
          timing: {
            createdAt: tx.createdAt,
            completedAt: tx.completedAt || null,
            processingTimeSeconds: processingTime,
            ageMinutes: transactionAge,
            formatted: {
              created: new Date(tx.createdAt).toLocaleString(),
              completed: tx.completedAt ? new Date(tx.completedAt).toLocaleString() : null
            }
          },
          
          // References
          references: {
            transactionId: tx.transactionId,
            retryCount: tx.retryCount || 0,
            lastRetryAt: tx.lastRetryAt || null
          },
          
          // Dashboard data
          dashboard: {
            priority: getTransactionPriority(tx.status, transactionAge),
            category: getTransactionCategory(tx.type),
            statusColor: getStatusColor(tx.status),
            icon: getTransactionIcon(tx.type),
            summary: generateTransactionSummary(tx, tokenSymbol, chainName, usdValue, kesValue)
          }
        };
      })
    );

    return res.json(standardResponse(
      true,
      'All onchain transactions retrieved successfully',
      {
        transactions: enhancedTransactions,
        summary: {
          total: totalTransactions,
          page,
          limit,
          pages: Math.ceil(totalTransactions / limit),
          filters: {
            chain: chain || null,
            tokenType: tokenType || null,
            dateFrom: dateFrom || null,
            dateTo: dateTo || null,
            userId: userId || null,
            minAmount: minAmount || null,
            maxAmount: maxAmount || null,
            status: status || null
          }
        },
        blockchain: {
          totalChains: Object.keys(enhancedTransactions.reduce((acc, tx) => {
            acc[tx.blockchain.chain] = true;
            return acc;
          }, {} as Record<string, boolean>)).length,
          chainDistribution: enhancedTransactions.reduce((acc, tx) => {
            acc[tx.blockchain.chain] = (acc[tx.blockchain.chain] || 0) + 1;
            return acc;
          }, {} as Record<string, number>),
          totalVolume: enhancedTransactions.reduce((sum, tx) => sum + tx.token.amount, 0),
          averageTransactionSize: enhancedTransactions.length > 0 ? 
            enhancedTransactions.reduce((sum, tx) => sum + tx.token.amount, 0) / enhancedTransactions.length : 0
        }
      }
    ));
  } catch (error) {
    return handleError(error, res, 'Failed to retrieve onchain transactions');
  }
};

/**
 * Get Fiat-Crypto conversion transactions (buy/sell crypto)
 */
export const getFiatCryptoTransactions = async (req: Request, res: Response) => {
  try {
    // Check if user is admin or has appropriate permissions
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json(standardResponse(
        false,
        'Admin access required',
        null,
        { code: 'ADMIN_ACCESS_REQUIRED', message: 'Only administrators can access fiat-crypto transactions' }
      ));
    }

    console.log('=== FETCHING FIAT-CRYPTO CONVERSION TRANSACTIONS ===');

    // Enhanced pagination and filtering
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const skip = (page - 1) * limit;

    // Comprehensive filters for fiat-crypto transactions
    const { 
      type, 
      chain, 
      tokenType, 
      dateFrom, 
      dateTo,
      userId,
      minAmount,
      maxAmount,
      status,
      conversionType
    } = req.query;
    
    // Build query - only fiat-crypto conversion transactions
    const query: any = { 
      type: { $in: ['fiat_to_crypto', 'crypto_to_fiat'] }
    };
    
    if (type && type !== 'all') query.type = type;
    if (chain) query.chain = chain;
    if (tokenType) query.tokenType = tokenType;
    if (userId) query.userId = userId;
    if (status) query.status = status;
    
    // Filter by conversion direction
    if (conversionType === 'buy') query.type = 'fiat_to_crypto';
    if (conversionType === 'sell') query.type = 'crypto_to_fiat';
    
    // Date range filtering
    if (dateFrom || dateTo) {
      query.createdAt = {};
      if (dateFrom) query.createdAt.$gte = new Date(dateFrom as string);
      if (dateTo) query.createdAt.$lte = new Date(dateTo as string);
    }
    
    // Amount range filtering
    if (minAmount || maxAmount) {
      query.amount = {};
      if (minAmount) query.amount.$gte = parseFloat(minAmount as string);
      if (maxAmount) query.amount.$lte = parseFloat(maxAmount as string);
    }

    // Get total count
    const totalTransactions = await Escrow.countDocuments(query);

    // Fetch fiat-crypto transactions with enhanced sorting
    const transactions = await Escrow.find(query)
      .sort({ createdAt: -1, amount: -1 })
      .skip(skip)
      .limit(limit)
      .populate('userId', 'phoneNumber email walletAddress');

    console.log(`Found ${transactions.length} fiat-crypto transactions out of ${totalTransactions} total`);

    // Enhanced formatting with conversion-specific details
    const enhancedTransactions = await Promise.all(
      transactions.map(async (tx: any) => {
        const metadata = tx.metadata || {};
        const tokenSymbol = metadata.tokenType || tx.tokenType || 'USDC';
        const chainName = metadata.chain || tx.chain || 'arbitrum';
        const cryptoAmount = typeof tx.cryptoAmount === 'string' ? parseFloat(tx.cryptoAmount) : tx.cryptoAmount;
        
        // Get conversion rates
        let currentUsdcRate = 133.5;
        let currentTokenRate = 133.5;
        try {
          currentUsdcRate = await getConversionRateWithCaching('USDC');
          if (tokenSymbol !== 'USDC') {
            currentTokenRate = await getConversionRateWithCaching(tokenSymbol);
          } else {
            currentTokenRate = currentUsdcRate;
          }
        } catch (error) {
          console.warn(`Failed to get conversion rates: ${error}`);
        }

        // Calculate values
        const usdValue = tokenSymbol === 'USDC' ? cryptoAmount : 
                        tokenSymbol === 'USDT' ? cryptoAmount :
                        cryptoAmount * (tokenSymbol === 'BTC' ? 50000 : 
                                      tokenSymbol === 'ETH' ? 3000 : 1);
        const kesValue = cryptoAmount * currentTokenRate;

        // Calculate conversion rate and fees
        const conversionRate = tx.amount > 0 ? cryptoAmount / tx.amount : 0;
        const effectiveRate = tx.amount > 0 ? tx.amount / cryptoAmount : 0;

        // Generate explorer URL if available
        const explorerUrl = tx.cryptoTransactionHash ? 
          generateExplorerUrl(chainName, tx.cryptoTransactionHash) : null;

        // Calculate timing metrics
        const transactionAge = Math.floor((Date.now() - new Date(tx.createdAt).getTime()) / (1000 * 60));
        const processingTime = tx.completedAt ? 
          Math.floor((new Date(tx.completedAt).getTime() - new Date(tx.createdAt).getTime()) / 1000) : null;

        return {
          // Core transaction data
          id: tx.transactionId,
          type: tx.type,
          status: tx.status,
          amount: tx.amount,
          
          // Conversion details
          conversion: {
            direction: tx.type === 'fiat_to_crypto' ? 'KES → Crypto' : 'Crypto → KES',
            type: tx.type,
            fiatAmount: tx.amount,
            cryptoAmount: cryptoAmount,
            conversionRate: conversionRate,
            effectiveRate: effectiveRate,
            rateDisplay: tx.type === 'fiat_to_crypto' ? 
              `1 ${tokenSymbol} = KES ${effectiveRate.toFixed(2)}` :
              `KES ${effectiveRate.toFixed(2)} = 1 ${tokenSymbol}`
          },
          
          // Token details
          token: {
            symbol: tokenSymbol,
            name: getTokenName(tokenSymbol),
            amount: cryptoAmount,
            decimals: getTokenDecimals(tokenSymbol)
          },
          
          // Multi-currency values
          values: {
            fiat: {
              amount: tx.amount,
              currency: 'KES',
              formatted: `KES ${tx.amount?.toLocaleString() || '0'}`
            },
            usd: {
              amount: usdValue,
              formatted: `$${usdValue.toFixed(2)}`
            },
            kes: {
              amount: kesValue,
              formatted: `KES ${kesValue.toLocaleString()}`
            }
          },
          
          // Blockchain details
          blockchain: {
            chain: chainName,
            network: getNetworkDisplayName(chainName),
            txHash: tx.cryptoTransactionHash || null,
            explorerUrl: explorerUrl,
            explorerName: getExplorerName(chainName)
          },
          
          // User details
          user: {
            id: tx.userId?._id || tx.userId,
            phone: tx.userId?.phoneNumber || 'Unknown',
            email: tx.userId?.email || 'Unknown',
            wallet: tx.userId?.walletAddress || 'Unknown'
          },
          
          // M-Pesa details
          mpesa: {
            transactionId: tx.mpesaTransactionId || null,
            receiptNumber: tx.mpesaReceiptNumber || null
          },
          
          // Timing
          timing: {
            createdAt: tx.createdAt,
            completedAt: tx.completedAt || null,
            processingTimeSeconds: processingTime,
            ageMinutes: transactionAge,
            formatted: {
              created: new Date(tx.createdAt).toLocaleString(),
              completed: tx.completedAt ? new Date(tx.completedAt).toLocaleString() : null
            }
          },
          
          // References
          references: {
            transactionId: tx.transactionId,
            retryCount: tx.retryCount || 0,
            lastRetryAt: tx.lastRetryAt || null
          },
          
          // Dashboard data
          dashboard: {
            priority: getTransactionPriority(tx.status, transactionAge),
            category: getTransactionCategory(tx.type),
            statusColor: getStatusColor(tx.status),
            icon: getTransactionIcon(tx.type),
            summary: generateTransactionSummary(tx, tokenSymbol, chainName, usdValue, kesValue)
          }
        };
      })
    );

    return res.json(standardResponse(
      true,
      'Fiat-crypto conversion transactions retrieved successfully',
      {
        transactions: enhancedTransactions,
        summary: {
          total: totalTransactions,
          page,
          limit,
          pages: Math.ceil(totalTransactions / limit),
          filters: {
            type: type || null,
            chain: chain || null,
            tokenType: tokenType || null,
            dateFrom: dateFrom || null,
            dateTo: dateTo || null,
            userId: userId || null,
            minAmount: minAmount || null,
            maxAmount: maxAmount || null,
            status: status || null,
            conversionType: conversionType || null
          }
        },
        conversions: {
          totalBuyVolume: enhancedTransactions
            .filter(tx => tx.conversion.type === 'fiat_to_crypto')
            .reduce((sum, tx) => sum + tx.amount, 0),
          totalSellVolume: enhancedTransactions
            .filter(tx => tx.conversion.type === 'crypto_to_fiat')
            .reduce((sum, tx) => sum + tx.amount, 0),
          totalCryptoVolume: enhancedTransactions.reduce((sum, tx) => sum + tx.token.amount, 0),
          averageConversionRate: enhancedTransactions.length > 0 ? 
            enhancedTransactions.reduce((sum, tx) => sum + tx.conversion.effectiveRate, 0) / enhancedTransactions.length : 0,
          conversionDistribution: enhancedTransactions.reduce((acc, tx) => {
            acc[tx.conversion.type] = (acc[tx.conversion.type] || 0) + 1;
            return acc;
          }, {} as Record<string, number>)
        }
      }
    ));
  } catch (error) {
    return handleError(error, res, 'Failed to retrieve fiat-crypto transactions');
  }
};

/**
 * Helper function to get blockchain confirmation status
 */
function getConfirmationStatus(status: string, txHash: string | null): { status: string; confirmations: number; isConfirmed: boolean } {
  if (!txHash) {
    return { status: 'pending', confirmations: 0, isConfirmed: false };
  }

  // Simple confirmation logic based on status
  if (status === 'completed') {
    return { status: 'confirmed', confirmations: 12, isConfirmed: true };
  }
  
  if (status === 'processing') {
    return { status: 'processing', confirmations: 3, isConfirmed: false };
  }
  
  if (status === 'pending') {
    return { status: 'pending', confirmations: 0, isConfirmed: false };
  }
  
  if (status === 'failed' || status === 'error') {
    return { status: 'failed', confirmations: 0, isConfirmed: false };
  }

  // Default fallback
  return { status: 'unknown', confirmations: 0, isConfirmed: false };
} 