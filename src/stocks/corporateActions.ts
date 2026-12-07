import { Schema, model, models } from 'mongoose';
import { STOCK_ASSETS, type StockSymbol } from './solanaAssets.config';
import { fetchXstockMultiplier } from './xstocksClient';
import { readOnchainMintState } from './market';
import { stockAlert, stockLog } from './observability';

/**
 * Corporate-action monitor.
 *
 * The issuer does not publish a corporate-actions collection; its public
 * schedule is the per-asset multiplier endpoint, which carries the next
 * multiplier and the timestamp it activates. A dividend or split therefore shows
 * up here as a pending multiplier, so this module polls those endpoints, warns
 * `STOCK_CORPORATE_ACTION_ALERT_HOURS` ahead, and lets the UI show the notice.
 */
const NOTICE_SCHEMA = new Schema(
  {
    _id: String,
    symbol: String,
    effectiveAt: Date,
    multiplier: Number,
    reason: String,
    alertedAt: Date,
  },
  { timestamps: true },
);
NOTICE_SCHEMA.index({ effectiveAt: 1 });
export const StockCorporateActionNotice =
  models.StockCorporateActionNotice || model('StockCorporateActionNotice', NOTICE_SCHEMA);

export interface StockCorporateAction {
  symbol: StockSymbol;
  currentMultiplier: number;
  pendingMultiplier?: number;
  effectiveAt?: string;
  hoursUntilActivation?: number;
  reason?: string;
  /** True once the activation is inside the alert window. */
  imminent: boolean;
}

export function corporateActionAlertHours(): number {
  const configured = Number(process.env.STOCK_CORPORATE_ACTION_ALERT_HOURS || '72');
  return Number.isFinite(configured) && configured >= 0 ? configured : 72;
}

function hoursBetween(from: number, to: number): number {
  return Number(((to - from) / 3_600_000).toFixed(2));
}

async function actionFor(
  symbol: StockSymbol,
  now: number,
): Promise<StockCorporateAction | null> {
  const [api, onchain] = await Promise.all([
    fetchXstockMultiplier(symbol).catch(() => undefined),
    readOnchainMintState('mainnet', STOCK_ASSETS.find(a => a.symbol === symbol)!.mint).catch(
      () => undefined,
    ),
  ]);

  const current = Number(api?.currentMultiplier ?? onchain?.multiplier ?? 0);
  const pending = Number(api?.newMultiplier ?? onchain?.pendingMultiplier ?? 0);
  const rawEffective = api?.activationDateTime ?? onchain?.multiplierEffectiveAt;
  const effectiveMs = rawEffective
    ? new Date(
        typeof rawEffective === 'number' ? rawEffective * (rawEffective < 1e12 ? 1000 : 1) : String(rawEffective),
      ).getTime()
    : undefined;

  const pendingIsReal = Number.isFinite(pending) && pending > 0;
  if (!pendingIsReal || !effectiveMs || !Number.isFinite(effectiveMs)) return null;

  const hours = hoursBetween(now, effectiveMs);
  return {
    symbol,
    currentMultiplier: Number.isFinite(current) && current > 0 ? current : 1,
    pendingMultiplier: pending,
    effectiveAt: new Date(effectiveMs).toISOString(),
    hoursUntilActivation: hours,
    reason: api?.reason || undefined,
    imminent: hours <= corporateActionAlertHours(),
  };
}

export async function stockCorporateActions(
  now: Date = new Date(),
): Promise<StockCorporateAction[]> {
  const actions = await Promise.all(
    STOCK_ASSETS.map(asset => actionFor(asset.symbol, now.getTime()).catch(() => null)),
  );
  return actions.filter((action): action is StockCorporateAction => action !== null);
}

/**
 * One poll: alert on every imminent activation, once per (symbol, effectiveAt).
 * Called by the scheduler and by the admin endpoint.
 */
export async function pollCorporateActions(now: Date = new Date()): Promise<number> {
  const actions = await stockCorporateActions(now);
  let alerted = 0;

  for (const action of actions) {
    if (!action.imminent || !action.effectiveAt) continue;
    const id = `${action.symbol}:${new Date(action.effectiveAt).getTime()}`;
    const existing = await StockCorporateActionNotice.findById(id).lean().catch(() => null);
    if (existing) continue;

    await StockCorporateActionNotice.create({
      _id: id,
      symbol: action.symbol,
      effectiveAt: new Date(action.effectiveAt),
      multiplier: action.pendingMultiplier,
      reason: action.reason,
      alertedAt: now,
    }).catch((error: any) => {
      if (error?.code !== 11000) throw error;
    });

    stockLog('stock.corporate_action.pending', {
      symbol: action.symbol,
      multiplier: action.pendingMultiplier ?? 0,
      effectiveAt: action.effectiveAt,
      hoursUntilActivation: action.hoursUntilActivation ?? 0,
    });
    await stockAlert(
      'stock.alert.corporate_action',
      `${action.symbol} multiplier ${action.pendingMultiplier} activates ${action.effectiveAt}`,
      {
        symbol: action.symbol,
        multiplier: action.pendingMultiplier ?? 0,
      },
    );
    alerted += 1;
  }

  return alerted;
}
