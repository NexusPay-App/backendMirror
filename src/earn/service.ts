import { logger } from '../config/logger';
import { User } from '../models/models';
import { EarnDisclosureAck } from '../models/earnDisclosureAck';
import { earnAdapters } from './adapters';
import { registerEarnAdapters } from './adapters/index';
import { executePrepared } from './executor';
import {
  alertLargeWithdrawal,
  alertReconciliation,
  observeVaults,
  recordEarnEvent,
} from './monitoring';
import {
  assertBetaAccess,
  assertDepositAllowed,
  assertEarnActive,
  assertWithdrawAllowed,
  assertWithdrawalsOpen,
  depositBlockReason,
  limitsFor,
  loadDisabledControls,
  betaAccessAllowed,
  earnEnabled,
  EarnRejection,
} from './riskControls';
import { chainProtocolEnablement } from './enablement';
import {
  beginIntent,
  markConfirmed,
  markFailed,
  markSubmitted,
  markForReview,
  pendingReconciliation,
  principalExposure,
  recordYieldSnapshot,
  userPositionLedger,
} from './ledger';
import { EarnRegistryError, getRegistryEntry, validateRegistry } from './registry';
import { VERIFIED_ADDRESS_MANIFEST } from './verificationManifest';
import { VERIFIED_VAULTS } from './vaultRegistry';
import type { EarnAsset, EarnChain, EarnProtocol, VaultSnapshot } from './types';

registerEarnAdapters();

/**
 * Application layer for Earn. It owns the order of operations:
 * authorise → verify the vault → check risks → write the intent → build →
 * execute → record the outcome. Adapters never see the ledger or the caps.
 */

export const EARN_DISCLOSURE = Object.freeze({
  version: '2026-12',
  updatedAt: '2026-12-04',
  paragraphs: [
    'Earn deposits are supplied to third-party lending protocols. Your balance is not a bank deposit and is not covered by deposit insurance.',
    'Yield is variable. The APY shown is the protocol rate at the time of the snapshot; it is not a promise or a projection, and it can fall to zero.',
    'Smart-contract, curator, oracle, liquidity and stablecoin risks apply. A protocol bug, a curator mistake or a market shock can cause loss of funds.',
    'Withdrawals can take longer than expected when a vault has low liquidity. In that case the app tells you before you confirm and again if a withdrawal cannot be fully served immediately.',
    'NexusPay does not guarantee yield and does not cover losses. Earn is offered in beta with per-user, per-vault and per-protocol caps.',
  ],
});

const ASSET_DECIMALS: Record<EarnAsset, number> = { USDC: 6, USDT: 6, EURC: 6 };
const STELLAR_DECIMALS = 7;

function decimalsFor(chain: EarnChain, asset: EarnAsset): number {
  return chain === 'stellar' ? STELLAR_DECIMALS : ASSET_DECIMALS[asset];
}

export interface VaultView extends VaultSnapshot {
  depositsOpen: boolean;
  /** Specific reason deposits are closed, or `null` when they are open. */
  blockedReason: string | null;
  limits: ReturnType<typeof limitsFor>;
}

function adapterFor(entry: { chain: EarnChain; protocol: EarnProtocol }) {
  return earnAdapters.require(entry.chain, entry.protocol);
}

async function disabledControls(): Promise<Set<string>> {
  try {
    return await loadDisabledControls();
  } catch (error) {
    logger.warn({ event: 'earn_controls_unavailable', error: (error as Error).message });
    // Fail closed on deposits but keep read-only screens working.
    return new Set(['earn:global']);
  }
}

export async function listVaults(assets?: readonly EarnAsset[]): Promise<VaultView[]> {
  const disabled = await disabledControls();
  const vaults = await Promise.all(
    VERIFIED_VAULTS.filter(entry => !assets || assets.includes(entry.asset)).map(async entry => {
      const adapter = earnAdapters.get(entry.chain, entry.protocol);
      if (!adapter) return null;
      let snapshot: VaultSnapshot;
      try {
        snapshot = await adapter.getVault(entry.id);
      } catch (error) {
        logger.warn({
          event: 'earn_vault_unavailable',
          vaultId: entry.id,
          error: (error as Error).name,
        });
        return null;
      }
      const blockedReason = depositBlockReason(
        snapshot.status,
        disabled,
        entry.chain,
        entry.protocol,
        entry.id,
      );
      return {
        ...snapshot,
        depositsOpen: blockedReason === null,
        blockedReason,
        limits: limitsFor(entry),
      } satisfies VaultView;
    }),
  );
  const visible = vaults.filter((vault): vault is VaultView => Boolean(vault));
  observeVaults(visible);
  return visible;
}

export async function getVault(vaultId: string): Promise<VaultView> {
  const entry = getRegistryEntry(vaultId);
  if (!entry) throw new EarnRegistryError('UNKNOWN_VAULT', 'This vault is not available.');
  const adapter = adapterFor(entry);
  let snapshot: VaultSnapshot;
  try {
    snapshot = await adapter.getVault(vaultId);
  } catch (error) {
    logger.warn({
      event: 'earn_vault_unavailable',
      vaultId,
      error: (error as Error).name,
    });
    throw new EarnRejection(
      'VAULT_UNAVAILABLE',
      'This vault could not be read from the protocol right now. Try again shortly.',
      503,
    );
  }
  const disabled = await disabledControls();
  const blockedReason = depositBlockReason(
    snapshot.status,
    disabled,
    entry.chain,
    entry.protocol,
    entry.id,
  );
  return {
    ...snapshot,
    depositsOpen: blockedReason === null,
    blockedReason,
    limits: limitsFor(entry),
  };
}

export async function positions(userId: string) {
  const exposure = await principalExposure(userId);
  const entries = VERIFIED_VAULTS.filter(entry => !!earnAdapters.get(entry.chain, entry.protocol));
  const fetched = await Promise.all(
    entries.map(async entry => {
      const adapter = earnAdapters.get(entry.chain, entry.protocol)!;
      try {
        const position = await adapter.getPosition(userId, entry.id);
        return { entry, position };
      } catch (error) {
        logger.warn({
          event: 'earn_position_unavailable',
          userId,
          vaultId: entry.id,
          error: (error as Error).name,
        });
        return { entry, position: null };
      }
    }),
  );
  const results = [];
  for (const { entry, position } of fetched) {
    if (!position) continue;
    const adapter = earnAdapters.get(entry.chain, entry.protocol);
    if (!adapter) continue;
    const principal = Math.max(0, exposure.byVault.get(entry.id) || 0);
    const accrued = Math.max(0, position.valueUsd - principal);
    if (accrued > 0) {
      await recordYieldSnapshot({
        userId,
        vaultId: entry.id,
        chain: entry.chain,
        protocol: entry.protocol,
        asset: entry.asset,
        assets: position.valueUsd,
        principal,
        apy: position.apy?.total ?? null,
      });
    }
    results.push({
      ...position,
      accruedYieldUsd: accrued,
      principalUsd: principal,
      vaultName: entry.name,
      protocolName: entry.protocolName,
    });
  }
  return results;
}

export async function history(userId: string) {
  const rows = await userPositionLedger(userId);
  return rows.map(row => ({
    id: String(row._id),
    vaultId: row.vaultId,
    chain: row.chain,
    protocol: row.protocol,
    asset: row.asset,
    type: row.type,
    status: row.status,
    amount: row.amount,
    apy: row.apy,
    transactionHash: row.transactionHash,
    explorerUrl: row.explorerUrl,
    createdAt: row.createdAt,
  }));
}

interface ActionInput {
  vaultId: string;
  amount?: string;
  idempotencyKey: string;
}

function validateAmount(amount: string | undefined): string {
  if (!amount) throw new EarnRejection('INVALID_AMOUNT', 'Enter an amount.');
  if (!/^\d+(\.\d{1,7})$/.test(amount) || Number(amount) <= 0) {
    throw new EarnRejection('INVALID_AMOUNT', 'Enter a valid amount with up to 7 decimals.');
  }
  if (Number(amount) > 1_000_000_000) {
    throw new EarnRejection('INVALID_AMOUNT', 'That amount is too large.');
  }
  return amount;
}

export function validateIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || !/^[A-Za-z0-9:_-]{8,128}$/.test(key)) {
    throw new EarnRejection('INVALID_REQUEST', 'A valid idempotency key is required.');
  }
  return key;
}

async function loadSigner(userId: string) {
  const user = await User.findById(userId).select('+privateKey');
  if (!user) throw new EarnRejection('BETA_ACCESS_REQUIRED', 'Account not found.', 404);
  return user;
}

export async function earnDisclosureAckStatus(userId: string) {
  const row = await EarnDisclosureAck.findOne({ userId, version: EARN_DISCLOSURE.version }).lean();
  return {
    version: EARN_DISCLOSURE.version,
    acknowledged: Boolean(row),
    acknowledgedAt: row?.acknowledgedAt ? new Date(row.acknowledgedAt).toISOString() : null,
  };
}

export async function acknowledgeEarnDisclosure(userId: string) {
  await EarnDisclosureAck.updateOne(
    { userId, version: EARN_DISCLOSURE.version },
    { $setOnInsert: { acknowledgedAt: new Date() } },
    { upsert: true },
  );
  return earnDisclosureAckStatus(userId);
}

export async function deposit(userId: string, input: ActionInput) {
  assertBetaAccess(userId);
  const acked = await EarnDisclosureAck.findOne({ userId, version: EARN_DISCLOSURE.version }).lean();
  if (!acked) {
    throw new EarnRejection(
      'DISCLOSURE_NOT_ACKNOWLEDGED',
      'Read and accept the Earn disclosure before your first deposit.',
      409,
    );
  }
  const amount = validateAmount(input.amount);
  const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
  const entry = getRegistryEntry(input.vaultId);
  if (!entry) throw new EarnRegistryError('UNKNOWN_VAULT', 'This vault is not available.');
  const disabled = await disabledControls();
  assertEarnActive(entry.chain, entry.protocol, entry.id, disabled);
  const adapter = adapterFor(entry);

  const vault = await adapter.getVault(entry.id);
  const amountUsd = Number(amount);
  const exposure = await principalExposure(userId);
  assertDepositAllowed({
    userId,
    entry,
    amountUsd,
    status: vault.status,
    userExposureUsd: Math.max(0, exposure.byVault.get(entry.id) || 0),
    protocolExposureUsd: Math.max(0, exposure.byProtocol.get(entry.protocol) || 0),
    vaultTvlUsd: vault.tvlUsd,
    limits: limitsFor(entry),
  });

  const { entry: row, replayed } = await beginIntent({
    userId,
    vaultId: entry.id,
    chain: entry.chain,
    protocol: entry.protocol,
    asset: entry.asset,
    type: 'deposit',
    idempotencyKey,
    amount,
    amountUnits: amount,
    apy: vault.apy?.total,
  });
  if (replayed) return replay(row);

  recordEarnEvent('earn_deposit_prepared', {
    transactionId: String(row._id),
    userId,
    vaultId: entry.id,
    chain: entry.chain,
    amount,
  });

  try {
    const quote = await adapter.prepareDeposit({
      userId,
      vaultId: entry.id,
      amount,
      idempotencyKey,
    });
    const signer = await loadSigner(userId);
    const result = await executePrepared(signer, quote.transaction);
    await markSubmitted(String(row._id), result.transactionHash, result.explorerUrl);
    await markConfirmed(String(row._id), { explorerUrl: result.explorerUrl });
    observeVaults([vault]);
    recordEarnEvent('earn_deposit_confirmed', {
      transactionId: String(row._id),
      userId,
      vaultId: entry.id,
      chain: entry.chain,
      transactionHash: result.transactionHash,
    });
    return {
      id: String(row._id),
      status: 'confirmed' as const,
      vaultId: entry.id,
      amount,
      transactionHash: result.transactionHash,
      explorerUrl: result.explorerUrl,
      vault,
    };
  } catch (error) {
    const hash = (error as { transactionHash?: string }).transactionHash;
    if (hash) await markSubmitted(String(row._id), hash);
    await markFailed(
      String(row._id),
      (error as { code?: string }).code || 'DEPOSIT_FAILED',
      (error as Error).message,
    );
    recordEarnEvent('earn_deposit_failed', {
      transactionId: String(row._id),
      userId,
      vaultId: entry.id,
      chain: entry.chain,
      error: (error as Error).name,
    });
    throw error;
  }
}

export async function withdraw(userId: string, input: ActionInput) {
  assertBetaAccess(userId);
  const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
  const entry = getRegistryEntry(input.vaultId);
  if (!entry) throw new EarnRegistryError('UNKNOWN_VAULT', 'This vault is not available.');
  const disabled = await disabledControls();
  // Withdrawals stay open when a protocol is kill-switched; only a global
  // disable stops funds from leaving a vault.
  assertWithdrawalsOpen(disabled);
  const adapter = adapterFor(entry);

  const position = await adapter.getPosition(userId, entry.id);
  if (!position) throw new EarnRejection('INVALID_AMOUNT', 'You have no position in this vault.', 409);
  const max = !input.amount || input.amount === 'max';
  const amount = max ? position.assets : validateAmount(input.amount);
  if (!max && Number(amount) > Number(position.assets) + 0.000001) {
    throw new EarnRejection('INVALID_AMOUNT', 'You cannot withdraw more than your position.');
  }

  const vault = await adapter.getVault(entry.id);
  assertWithdrawAllowed(vault.status);

  const { entry: row, replayed } = await beginIntent({
    userId,
    vaultId: entry.id,
    chain: entry.chain,
    protocol: entry.protocol,
    asset: entry.asset,
    type: 'withdraw',
    idempotencyKey,
    amount,
    amountUnits: amount,
    apy: vault.apy?.total,
    metadata: { max },
  });
  if (replayed) return replay(row);

  recordEarnEvent('earn_withdraw_prepared', {
    transactionId: String(row._id),
    userId,
    vaultId: entry.id,
    chain: entry.chain,
    amount,
  });
  alertLargeWithdrawal({
    userId,
    vaultId: entry.id,
    amountUsd: Number(amount),
    transactionId: String(row._id),
  });

  try {
    const quote = await adapter.prepareWithdraw({
      userId,
      vaultId: entry.id,
      amount: max ? 'max' : amount,
      idempotencyKey,
    });
    const signer = await loadSigner(userId);
    const result = await executePrepared(signer, quote.transaction);
    await markSubmitted(String(row._id), result.transactionHash, result.explorerUrl);
    await markConfirmed(String(row._id), { explorerUrl: result.explorerUrl });
    recordEarnEvent('earn_withdraw_confirmed', {
      transactionId: String(row._id),
      userId,
      vaultId: entry.id,
      chain: entry.chain,
      transactionHash: result.transactionHash,
    });
    return {
      id: String(row._id),
      status: 'confirmed' as const,
      vaultId: entry.id,
      amount,
      transactionHash: result.transactionHash,
      explorerUrl: result.explorerUrl,
      vault,
      notice:
        vault.status === 'low_liquidity'
          ? 'This vault has low liquidity. Part of the withdrawal may take longer to settle.'
          : undefined,
    };
  } catch (error) {
    const hash = (error as { transactionHash?: string }).transactionHash;
    if (hash) await markSubmitted(String(row._id), hash);
    await markFailed(
      String(row._id),
      (error as { code?: string }).code || 'WITHDRAW_FAILED',
      (error as Error).message,
    );
    recordEarnEvent('earn_withdraw_failed', {
      transactionId: String(row._id),
      userId,
      vaultId: entry.id,
      chain: entry.chain,
      error: (error as Error).name,
    });
    throw error;
  }
}

function replay(row: any) {
  if (row.status === 'confirmed') {
    return {
      id: String(row._id),
      status: 'confirmed' as const,
      vaultId: row.vaultId,
      amount: row.amount,
      transactionHash: row.transactionHash,
      explorerUrl: row.explorerUrl,
      replayed: true,
    };
  }
  if (row.status === 'failed') {
          throw new EarnRejection(
      'INVALID_REQUEST',
      'That request already failed. Start a new one to try again.',
      409,
    );
  }
  throw new EarnRejection('INVALID_REQUEST', 'That request is still being processed.', 409);
}

export async function earnStatus() {
  const disabled = await disabledControls();
  return {
    enabled: earnEnabled(),
    // Mirrors the real gate: in production, no allowlist and no EARN_BETA_OPEN
    // means closed beta, not "open".
    betaOpen: process.env.EARN_BETA_OPEN === 'true' || (process.env.NODE_ENV !== 'production' && !process.env.EARN_BETA_ALLOWLIST),
    adapters: earnAdapters.list().map(adapter => ({
      chain: adapter.chain,
      protocol: adapter.protocol,
      ...chainProtocolEnablement(adapter.chain, adapter.protocol),
    })),
    registry: {
      vaults: VERIFIED_VAULTS.length,
      errors: validateRegistry(VERIFIED_VAULTS, VERIFIED_ADDRESS_MANIFEST),
    },
    disabled: [...disabled],
    disclosureVersion: EARN_DISCLOSURE.version,
  };
}

export async function reconcile(limit = 25) {
  const rows = await pendingReconciliation(limit);
  const summary = { checked: rows.length, confirmed: 0, failed: 0, review: 0 };
  for (const row of rows) {
    const age = Date.now() - new Date(row.createdAt).getTime();
    if (!row.transactionHash) {
      if (age > 15 * 60 * 1000) {
        await markForReview(String(row._id), 'No chain signature was recorded after 15 minutes.');
        alertReconciliation({
          transactionId: String(row._id),
          vaultId: row.vaultId,
          reason: 'Earn transaction has no chain signature',
        });
        summary.review += 1;
      }
      continue;
    }
    const adapter = earnAdapters.get(row.chain as EarnChain, row.protocol as EarnProtocol);
    if (!adapter) continue;
    try {
      const status = await adapter.getTransactionStatus(row.transactionHash);
      if (status === 'confirmed') {
        await markConfirmed(String(row._id));
        recordEarnEvent('earn_reconciled', {
          transactionId: String(row._id),
          vaultId: row.vaultId,
          status,
        });
        summary.confirmed += 1;
      } else if (status === 'failed') {
        await markFailed(String(row._id), 'CHAIN_FAILED', 'The chain rejected this transaction.');
        summary.failed += 1;
      }
    } catch (error) {
      logger.warn({
        event: 'earn_reconcile_failed',
        transactionId: String(row._id),
        error: (error as Error).name,
      });
    }
  }
  return summary;
}

let reconciliationStarted = false;

/** Background reconciliation, started once per process. */
export function startEarnReconciliation(): void {
  if (reconciliationStarted || process.env.NODE_ENV === 'test') return;
  reconciliationStarted = true;
  const interval = Number(process.env.EARN_RECONCILE_INTERVAL_MS || 60_000);
  if (!Number.isFinite(interval) || interval < 10_000) return;
  const timer = setInterval(() => {
    reconcile().catch(error =>
      logger.warn({ event: 'earn_reconcile_unavailable', error: (error as Error).message }),
    );
  }, interval);
  timer.unref?.();
}

export { betaAccessAllowed };
