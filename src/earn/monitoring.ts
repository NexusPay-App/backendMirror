import { logger } from '../config/logger';
import type { VaultSnapshot } from './types';

/**
 * Earn monitoring.
 *
 * Alerts are emitted as structured logs (`event: 'earn_alert'`) so they can be
 * routed without extra infrastructure, and kept in a bounded in-process ring so
 * the admin view can show what fired recently. Nothing here throws into the
 * request path.
 */

export type EarnAlertKind =
  | 'apy_drop'
  | 'status_change'
  | 'low_liquidity'
  | 'large_withdrawal'
  | 'depeg'
  | 'reconciliation';

export interface EarnAlert {
  id: string;
  kind: EarnAlertKind;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  vaultId?: string;
  at: string;
  data?: Record<string, unknown>;
}

const MAX_ALERTS = 200;
const alerts: EarnAlert[] = [];
const lastSeen = new Map<string, VaultSnapshot>();
const dedupe = new Map<string, number>();
const DEDUPE_MS = 30 * 60 * 1000;

function emit(alert: Omit<EarnAlert, 'id' | 'at'>): EarnAlert {
  const key = `${alert.kind}:${alert.vaultId || ''}:${alert.message}`;
  const now = Date.now();
  const seen = dedupe.get(key) || 0;
  const record: EarnAlert = {
    ...alert,
    id: `${now}-${alerts.length}`,
    at: new Date(now).toISOString(),
  };
  if (now - seen < DEDUPE_MS) return record;
  dedupe.set(key, now);
  alerts.unshift(record);
  if (alerts.length > MAX_ALERTS) alerts.length = MAX_ALERTS;
  logger.warn({
    event: 'earn_alert',
    kind: alert.kind,
    severity: alert.severity,
    vaultId: alert.vaultId,
    message: alert.message,
    ...alert.data,
  });
  return record;
}

export function listAlerts(limit = 50): EarnAlert[] {
  return alerts.slice(0, Math.max(1, Math.min(limit, MAX_ALERTS)));
}

/** Transaction-keyed structured log for every Earn action. */
export function recordEarnEvent(
  event:
    | 'earn_deposit_prepared'
    | 'earn_deposit_submitted'
    | 'earn_deposit_confirmed'
    | 'earn_deposit_failed'
    | 'earn_withdraw_prepared'
    | 'earn_withdraw_submitted'
    | 'earn_withdraw_confirmed'
    | 'earn_withdraw_failed'
    | 'earn_reconciled'
    | 'earn_vault_snapshot',
  fields: { transactionId?: string; userId?: string; vaultId?: string; chain?: string; [key: string]: unknown },
) {
  logger.info({ event, ...fields });
}

/**
 * Compares a vault with its previous observation and returns any alerts.
 * First observation only records a baseline.
 */
export function observeVault(vault: VaultSnapshot): EarnAlert[] {
  const previous = lastSeen.get(vault.id);
  lastSeen.set(vault.id, vault);
  if (!previous) return [];

  const raised: EarnAlert[] = [];
  // A vault that publishes no readable rate reports `apy: null`; there is no
  // drop to compare, so APY monitoring is skipped rather than guessed.
  const previousApy = previous.apy?.total ?? null;
  const currentApy = vault.apy?.total ?? null;
  if (previousApy !== null && currentApy !== null) {
    const drop = previousApy - currentApy;
    if (previousApy >= 1 && (drop >= 2 || drop / previousApy >= 0.25)) {
      raised.push(
        emit({
          kind: 'apy_drop',
          severity: drop >= 4 ? 'critical' : 'warning',
          vaultId: vault.id,
          message: `APY fell from ${previousApy.toFixed(2)}% to ${currentApy.toFixed(2)}%`,
          data: { chain: vault.chain, protocol: vault.protocol },
        }),
      );
    }
  }

  if (previous.status !== vault.status) {
    raised.push(
      emit({
        kind: 'status_change',
        severity: vault.status === 'paused' ? 'critical' : 'warning',
        vaultId: vault.id,
        message: `Vault status changed from ${previous.status} to ${vault.status}`,
        data: { chain: vault.chain, protocol: vault.protocol },
      }),
    );
  }

  if (
    vault.availableLiquidityUsd !== null &&
    vault.tvlUsd > 0 &&
    vault.availableLiquidityUsd / vault.tvlUsd < 0.05 &&
    vault.status !== 'low_liquidity'
  ) {
    raised.push(
      emit({
        kind: 'low_liquidity',
        severity: 'warning',
        vaultId: vault.id,
        message: 'Less than 5% of vault value is immediately withdrawable',
        data: {
          availableUsd: Math.round(vault.availableLiquidityUsd),
          tvlUsd: Math.round(vault.tvlUsd),
        },
      }),
    );
  }

  // Only log when something moved; the vault list is read on every screen load.
  if (previousApy !== null && currentApy !== null && Math.abs(previousApy - currentApy) >= 0.01) {
    recordEarnEvent('earn_vault_snapshot', {
      vaultId: vault.id,
      chain: vault.chain,
      protocol: vault.protocol,
      apy: currentApy,
      status: vault.status,
    });
  }
  return raised;
}

export function observeVaults(vaults: readonly VaultSnapshot[]): EarnAlert[] {
  return vaults.flatMap(vault => {
    try {
      return observeVault(vault);
    } catch {
      return [];
    }
  });
}

export function alertLargeWithdrawal(input: {
  userId: string;
  vaultId: string;
  amountUsd: number;
  transactionId?: string;
}) {
  const threshold = Number(process.env.EARN_LARGE_WITHDRAWAL_USD || 10_000);
  if (!Number.isFinite(input.amountUsd) || input.amountUsd < threshold) return null;
  return emit({
    kind: 'large_withdrawal',
    severity: 'warning',
    vaultId: input.vaultId,
    message: `Withdrawal of $${input.amountUsd.toLocaleString()} is at or above the $${threshold.toLocaleString()} threshold`,
    data: { userId: input.userId, transactionId: input.transactionId },
  });
}

/** Stablecoin depeg guard. 2% below $1 is the default warning line. */
export function checkStablecoinDepeg(symbol: string, priceUsd: number, source = 'internal') {
  const floor = Number(process.env.EARN_DEPEG_THRESHOLD || 0.98);
  if (!Number.isFinite(priceUsd) || priceUsd >= floor) return null;
  return emit({
    kind: 'depeg',
    severity: 'critical',
    message: `${symbol} is trading at $${priceUsd.toFixed(4)} (below the $${floor} floor)`,
    data: { symbol, priceUsd, source },
  });
}

export function alertReconciliation(input: { transactionId: string; vaultId?: string; reason: string }) {
  return emit({
    kind: 'reconciliation',
    severity: 'warning',
    vaultId: input.vaultId,
    message: input.reason,
    data: { transactionId: input.transactionId },
  });
}
