import { ChainPaymentError } from '../services/chainErrors';
import { StockOrder } from './stockOrder';

/**
 * Beta controls: who may trade, and how much.
 *
 * These sit in front of the notional limits in `solanaAssets.config.ts`. The
 * allowlist is deliberately optional — an empty value opens the beta, which is
 * what a stage-1 internal test needs — but setting it restricts every order to
 * the listed accounts.
 */
const WILDCARD = '*';
const COUNTED_STATUSES = ['preparing', 'submitted', 'pending', 'confirmed', 'review'];

export function betaAllowlist(): string[] {
  return String(process.env.STOCKS_BETA_ALLOWLIST || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
}

function userIdentities(user: any): string[] {
  return [user?._id, user?.email, user?.phoneNumber, user?.name]
    .filter(Boolean)
    .map(value => String(value).trim().toLowerCase());
}

export function betaAccessAllowed(user: any): boolean {
  const allowlist = betaAllowlist();
  if (!allowlist.length) return true;
  if (allowlist.includes(WILDCARD)) return true;
  const identities = userIdentities(user);
  return identities.some(identity => allowlist.includes(identity));
}

export function assertStockBetaAccess(user: any): void {
  if (!betaAccessAllowed(user))
    throw new ChainPaymentError(
      'STOCK_BETA_ONLY',
      'Tokenized stocks are in a limited beta. This account is not on the beta list yet.',
      403,
    );
}

export function stockDailyCapUsd(): number {
  const configured = Number(process.env.STOCK_DAILY_NOTIONAL_USD || '20000');
  return Number.isFinite(configured) && configured > 0 ? configured : 20_000;
}

function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Sum of everything this user started today that is not a hard failure. */
export async function dailyNotionalUsedUsd(
  userId: unknown,
  now: Date = new Date(),
): Promise<number> {
  const rows = await StockOrder.find(
    {
      userId,
      createdAt: { $gte: startOfUtcDay(now) },
      status: { $in: COUNTED_STATUSES },
    },
    { notionalUsd: 1 },
  )
    .lean<any[]>()
    .catch(() => []);
  return rows.reduce((total, row) => total + (Number(row.notionalUsd) || 0), 0);
}

/** Refuse an order that would push the user past today's notional cap. */
export async function assertStockDailyCap(
  userId: unknown,
  notionalUsd: number,
  now: Date = new Date(),
): Promise<void> {
  const cap = stockDailyCapUsd();
  const used = await dailyNotionalUsedUsd(userId, now);
  if (used + notionalUsd > cap)
    throw new ChainPaymentError(
      'DAILY_CAP_EXCEEDED',
      `Today's tokenized-stock limit is $${cap.toFixed(0)}. You have $${Math.max(
        0,
        cap - used,
      ).toFixed(2)} left; try a smaller order or continue tomorrow.`,
      409,
    );
}
