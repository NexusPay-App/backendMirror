import bcrypt from 'bcryptjs';
import type { Request, Response, NextFunction } from 'express';
import { auditEvent } from '../services/securityAudit';

/**
 * Password confirmation for stock orders, with a brute-force limit.
 *
 * `authorizeChainPayment` alone answered 401 as often as a client cared to ask.
 * An order moves money, so a wrong password here is counted per account and the
 * account is locked out of confirmation for a window once the cap is reached.
 * Successful confirmation clears the counter.
 */
const attempts = new Map<string, { count: number; resetAt: number }>();

export function stockOrderAuthLimit(): number {
  const configured = Number(process.env.STOCKS_ORDER_AUTH_ATTEMPTS || '5');
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 5;
}

export function stockOrderAuthWindowMs(): number {
  const configured = Number(process.env.STOCKS_ORDER_AUTH_WINDOW_MS || '900000'); // 15 min
  return Number.isFinite(configured) && configured > 0 ? configured : 15 * 60_000;
}

export function clearStockOrderAuthAttempts(key?: string): void {
  if (key) attempts.delete(key);
  else attempts.clear();
}

export function stockOrderAuthState(key: string, now: number = Date.now()) {
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) return { count: 0, resetAt: now };
  return entry;
}

export async function authorizeStockOrder(req: Request, res: Response, next: NextFunction) {
  const key = String(req.user?._id || req.ip || 'anonymous');
  const now = Date.now();
  const state = stockOrderAuthState(key, now);

  if (state.count >= stockOrderAuthLimit()) {
    const retryAfter = Math.max(1, Math.ceil((state.resetAt - now) / 1000));
    res.set('Retry-After', String(retryAfter));
    return void res.status(429).json({
      success: false,
      error: {
        code: 'PAYMENT_AUTH_LOCKED',
        message: 'Too many wrong passwords. Wait a few minutes before confirming another stock order.',
      },
    });
  }

  const valid =
    typeof req.body?.password === 'string' &&
    !!req.user?.password &&
    (await bcrypt.compare(req.body.password, req.user.password));

  if (!valid) {
    const nextState =
      state.count === 0
        ? { count: 1, resetAt: now + stockOrderAuthWindowMs() }
        : { count: state.count + 1, resetAt: state.resetAt };
    attempts.set(key, nextState);
    void auditEvent({
      source: 'server',
      action: 'stocks.order.password_failed',
      outcome: 'denied',
      severity: 'high',
      actorId: key,
      detail: `attempt:${nextState.count}`,
    }).catch(() => undefined);
    return void res.status(401).json({
      success: false,
      error: {
        code: 'PAYMENT_AUTH_REQUIRED',
        message: 'Confirm this payment with your password.',
      },
    });
  }

  attempts.delete(key);
  next();
}
