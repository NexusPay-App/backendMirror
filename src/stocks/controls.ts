import { Schema, model, models } from 'mongoose';
import { ChainPaymentError } from '../services/chainErrors';

/**
 * Operator kill switch.
 *
 * One document decides whether check-in and check-out are open. It is read on
 * every order (with a short cache) so an incident can be stopped without a
 * deploy, and `STOCKS_TRADING_ENABLED=false` still works for a deployment that
 * has no database row yet.
 */
const schema = new Schema(
  {
    _id: String,
    tradingEnabled: { type: Boolean, default: true },
    reason: String,
    actorId: String,
  },
  { timestamps: true },
);

export const StockControl = models.StockControl || model('StockControl', schema);

const CACHE_MS = 5_000;

export interface StockTradingStatus {
  enabled: boolean;
  reason?: string;
  updatedAt?: string;
  source: 'environment' | 'database' | 'default';
}

let cache: { at: number; value: StockTradingStatus } | undefined;

export function environmentTradingEnabled(): boolean {
  return process.env.STOCKS_TRADING_ENABLED !== 'false';
}

export async function stockTradingStatus(): Promise<StockTradingStatus> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_MS) return cache.value;

  let value: StockTradingStatus = {
    enabled: environmentTradingEnabled(),
    source: environmentTradingEnabled() ? 'default' : 'environment',
    reason: environmentTradingEnabled()
      ? undefined
      : 'Tokenized-stock trading is switched off on this deployment.',
  };

  try {
    const row = await StockControl.findById('stocks').lean<any>();
    if (row) {
      value = {
        enabled: row.tradingEnabled === true,
        reason: row.reason || undefined,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : undefined,
        source: 'database',
      };
    }
  } catch {
    // A database blip must not open the switch: the environment default stands.
  }

  cache = { at: now, value };
  return value;
}

export async function setStockTradingEnabled(
  enabled: boolean,
  options: { reason?: string; actorId?: string } = {},
): Promise<StockTradingStatus> {
  const row = await StockControl.findByIdAndUpdate(
    'stocks',
    {
      $set: {
        tradingEnabled: enabled,
        reason: options.reason,
        actorId: options.actorId,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  cache = undefined;
  return {
    enabled: row.tradingEnabled === true,
    reason: row.reason || undefined,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : undefined,
    source: 'database',
  };
}

export function clearStockControlCache(): void {
  cache = undefined;
}

/** Throws unless check-in and check-out are currently open. */
export async function assertStockTradingEnabled(): Promise<StockTradingStatus> {
  const status = await stockTradingStatus();
  if (!status.enabled)
    throw new ChainPaymentError(
      'STOCKS_PAUSED',
      status.reason ||
        'Tokenized-stock trading is paused right now. Nothing was submitted; try again later.',
      503,
    );
  return status;
}
