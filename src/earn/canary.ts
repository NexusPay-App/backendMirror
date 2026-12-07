import { logger } from '../config/logger';
import { User } from '../models/models';
import { EarnLedgerEntry } from '../models/earnLedger';
import { earnAdapters } from './adapters';
import { registerEarnAdapters } from './adapters/index';
import {
  CANARY_AMOUNT_CAP_USD,
  canaryReportPath,
  type CanaryCheck,
  type CanaryLeg,
  type CanaryReport,
} from './enablement';
import { executePrepared } from './executor';
import { beginIntent, markConfirmed, markFailed, markSubmitted } from './ledger';
import {
  formatPreflight,
  runPreflight,
  type PreflightReport,
} from './preflight';
import { getRegistryEntry } from './registry';
import { VERIFIED_VAULTS, type VaultRegistryEntry } from './vaultRegistry';
import type { EarnChain, EarnProtocol, VaultSnapshot } from './types';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';

/**
 * The canary: one real $10 deposit and full withdrawal per chain/protocol,
 * written up as a JSON report that gates protocol enablement.
 *
 * It deliberately goes through the same adapter → ledger → executor path as a
 * user action, but it does not use the HTTP service, so the API's enablement
 * gate stays absolute. The amount is capped in code at $10 and cannot be raised
 * by a flag.
 */

export class CanaryRefused extends Error {
  constructor(
    message: string,
    readonly report?: PreflightReport,
  ) {
    super(message);
    this.name = 'CanaryRefused';
  }
}

export interface CanaryArgs {
  chain: EarnChain;
  protocol: EarnProtocol;
  amountUsd: number;
}

const CHAINS: readonly EarnChain[] = ['ethereum', 'base', 'arbitrum', 'solana', 'stellar', 'arc'];
const PROTOCOLS: readonly EarnProtocol[] = [
  'aave-v3',
  'morpho',
  'jupiter-lend',
  'blend-v2',
  'arc-erc4626',
];

/** Parses `--chain X --protocol Y [--amount N]`. Rejects unknown values. */
export function parseCanaryArgs(argv: readonly string[]): CanaryArgs {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new CanaryRefused(`Unexpected argument "${token}"`);
    const [name, inline] = token.slice(2).split('=');
    const value = inline ?? argv[index + 1];
    if (!value || value.startsWith('--')) throw new CanaryRefused(`--${name} needs a value`);
    if (inline === undefined) index += 1;
    flags.set(name, value);
  }
  const chain = flags.get('chain') as EarnChain | undefined;
  const protocol = flags.get('protocol') as EarnProtocol | undefined;
  if (!chain || !CHAINS.includes(chain)) {
    throw new CanaryRefused(`--chain must be one of ${CHAINS.join(', ')}`);
  }
  if (!protocol || !PROTOCOLS.includes(protocol)) {
    throw new CanaryRefused(`--protocol must be one of ${PROTOCOLS.join(', ')}`);
  }
  return { chain, protocol, amountUsd: canaryAmount(flags.get('amount')) };
}

/** Hard $10 cap. A larger value is refused, never trimmed. */
export function canaryAmount(value?: string | number): number {
  if (value === undefined || value === '') return CANARY_AMOUNT_CAP_USD;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new CanaryRefused('--amount must be a positive number');
  }
  if (parsed > CANARY_AMOUNT_CAP_USD) {
    throw new CanaryRefused(
      `--amount cannot exceed $${CANARY_AMOUNT_CAP_USD}; the canary cap is fixed in code`,
    );
  }
  return parsed;
}

/** The single registry vault a canary targets, USDC first. */
export function canaryVault(chain: EarnChain, protocol: EarnProtocol): VaultRegistryEntry {
  const entry =
    getRegistryEntry(`${protocol}-${chain}-usdc`) ??
    VERIFIED_VAULTS.find(candidate => candidate.chain === chain && candidate.protocol === protocol);
  if (!entry) {
    throw new CanaryRefused(`No verified ${protocol} vault exists on ${chain}`);
  }
  return entry;
}

/** A paused or low-liquidity vault cannot be canaried. */
export function assertVaultUsable(snapshot: VaultSnapshot): void {
  if (snapshot.status !== 'active') {
    throw new CanaryRefused(`Vault ${snapshot.id} is ${snapshot.status}; the canary needs an active vault`);
  }
  return;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export interface CanaryOptions extends CanaryArgs {
  userId?: string;
  now?: Date;
  /** Injected by tests only; production always runs the real preflight. */
  preflight?: PreflightReport;
  pollAttempts?: number;
  pollDelayMs?: number;
}

function check(checks: CanaryCheck[], name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, ...(detail ? { detail } : {}) });
}

async function waitForConfirmation(
  chain: EarnChain,
  protocol: EarnProtocol,
  hash: string,
  attempts: number,
  delayMs: number,
): Promise<void> {
  const adapter = earnAdapters.require(chain, protocol);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const status = await adapter.getTransactionStatus(hash);
    if (status === 'confirmed') return;
    if (status === 'failed') throw new Error(`Chain reported ${hash} as failed`);
    await sleep(delayMs);
  }
  throw new Error(`Transaction ${hash} was not confirmed after ${attempts} polls`);
}

async function verifyLedger(ledgerId: string, hash: string, explorerUrl: string): Promise<void> {
  const row = await EarnLedgerEntry.findById(ledgerId).lean<{
    status: string;
    transactionHash?: string;
    explorerUrl?: string;
  }>();
  if (!row) throw new Error(`Ledger row ${ledgerId} is missing`);
  if (row.status !== 'confirmed') throw new Error(`Ledger row ${ledgerId} is ${row.status}`);
  if (row.transactionHash !== hash) throw new Error(`Ledger hash ${row.transactionHash} != ${hash}`);
  if (row.explorerUrl !== explorerUrl) {
    throw new Error(`Ledger explorer link ${row.explorerUrl} != ${explorerUrl}`);
  }
}

function writeReport(report: CanaryReport): string {
  const file = canaryReportPath(report.chain, report.protocol);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, file);
  return file;
}

/**
 * Runs one canary end to end. Refuses before signing unless the injected/real
 * preflight is green, the vault is active and a canary user exists.
 */
export async function runCanary(options: CanaryOptions): Promise<{ report: CanaryReport; file: string }> {
  registerEarnAdapters();
  const startedAt = (options.now ?? new Date()).toISOString();
  const amountUsd = canaryAmount(options.amountUsd);
  const entry = canaryVault(options.chain, options.protocol);
  const checks: CanaryCheck[] = [];

  const preflight = options.preflight ?? (await runPreflight({ chains: [options.chain], protocols: [options.protocol] }));
  if (!preflight.ok) {
    const failed = preflight.checks.filter(row => row.state === 'fail').map(row => `${row.group}/${row.name}`);
    throw new CanaryRefused(
      `Preflight is red for ${options.chain}/${options.protocol}: ${failed.join(', ')}`,
      preflight,
    );
  }
  check(checks, 'preflight green', true, `${preflight.checks.length} checks`);

  const userId = options.userId ?? process.env.EARN_CANARY_USER_ID?.trim();
  if (!userId) throw new CanaryRefused('EARN_CANARY_USER_ID must name a funded NexusPay account');
  if (!mongoose.isValidObjectId(userId)) {
    throw new CanaryRefused(`EARN_CANARY_USER_ID must be a Mongo _id (received "${userId}")`);
  }
  const user = await User.findById(userId).select('+privateKey');
  if (!user) throw new CanaryRefused(`Canary user ${userId} does not exist`);

  const adapter = earnAdapters.require(options.chain, options.protocol);
  const before = await adapter.getVault(entry.id);
  assertVaultUsable(before);
  check(checks, 'vault active before deposit', true, `${before.status}, $${before.tvlUsd.toFixed(0)} TVL`);

  const stamp = (options.now ?? new Date()).toISOString();
  const baseKey = `${options.chain}:${options.protocol}:${stamp}`;
  const decimals = entry.chain === 'stellar' ? 0 : 2;
  const amount = amountUsd.toFixed(decimals);

  let depositLeg: CanaryLeg | undefined;
  let withdrawLeg: CanaryLeg | undefined;

  try {
    const intent = await beginIntent({
      userId,
      vaultId: entry.id,
      chain: entry.chain,
      protocol: entry.protocol,
      asset: entry.asset,
      type: 'deposit',
      idempotencyKey: `earn:canary:deposit:${baseKey}`,
      amount,
      amountUnits: amount,
      apy: before.apy?.total,
    });
    const quote = await adapter.prepareDeposit({
      userId,
      vaultId: entry.id,
      amount,
      idempotencyKey: `earn:canary:deposit:${baseKey}`,
    });
    const deposit = await executePrepared(user as any, quote.transaction);
    await markSubmitted(String(intent.entry._id), deposit.transactionHash, deposit.explorerUrl);
    await waitForConfirmation(
      options.chain,
      options.protocol,
      deposit.transactionHash,
      options.pollAttempts ?? 60,
      options.pollDelayMs ?? 3_000,
    );
    await markConfirmed(String(intent.entry._id), { explorerUrl: deposit.explorerUrl });
    await verifyLedger(String(intent.entry._id), deposit.transactionHash, deposit.explorerUrl);
    check(checks, 'deposit ledger confirmed', true, String(intent.entry._id));

    const expectedExplorer = adapter.explorerUrl(deposit.transactionHash);
    check(
      checks,
      'deposit explorer link',
      deposit.explorerUrl === expectedExplorer && /^https:\/\//.test(expectedExplorer),
      expectedExplorer,
    );

    const afterDeposit = await adapter.getPosition(userId, entry.id);
    check(
      checks,
      'position reflects the deposit',
      Boolean(afterDeposit) && Number(afterDeposit!.assets) >= amountUsd * 0.99,
      afterDeposit ? `${afterDeposit.assets} ${entry.asset}` : 'no position',
    );
    depositLeg = {
      transactionHash: deposit.transactionHash,
      explorerUrl: deposit.explorerUrl,
      ledgerId: String(intent.entry._id),
      balanceAfter: afterDeposit?.assets ?? '0',
      confirmedAt: new Date().toISOString(),
    };

    const withdrawIntent = await beginIntent({
      userId,
      vaultId: entry.id,
      chain: entry.chain,
      protocol: entry.protocol,
      asset: entry.asset,
      type: 'withdraw',
      idempotencyKey: `earn:canary:withdraw:${baseKey}`,
      amount: afterDeposit?.assets ?? amount,
      amountUnits: afterDeposit?.assets ?? amount,
      apy: before.apy?.total,
      metadata: { canary: true, max: true },
    });
    const withdrawQuote = await adapter.prepareWithdraw({
      userId,
      vaultId: entry.id,
      amount: 'max',
      idempotencyKey: `earn:canary:withdraw:${baseKey}`,
    });
    const withdrawal = await executePrepared(user as any, withdrawQuote.transaction);
    await markSubmitted(String(withdrawIntent.entry._id), withdrawal.transactionHash, withdrawal.explorerUrl);
    await waitForConfirmation(
      options.chain,
      options.protocol,
      withdrawal.transactionHash,
      options.pollAttempts ?? 60,
      options.pollDelayMs ?? 3_000,
    );
    await markConfirmed(String(withdrawIntent.entry._id), { explorerUrl: withdrawal.explorerUrl });
    await verifyLedger(String(withdrawIntent.entry._id), withdrawal.transactionHash, withdrawal.explorerUrl);
    check(checks, 'withdrawal ledger confirmed', true, String(withdrawIntent.entry._id));

    const afterWithdraw = await adapter.getPosition(userId, entry.id);
    const left = afterWithdraw ? Number(afterWithdraw.assets) : 0;
    check(checks, 'position drained', left <= 0.01, `${left} ${entry.asset} left`);
    withdrawLeg = {
      transactionHash: withdrawal.transactionHash,
      explorerUrl: withdrawal.explorerUrl,
      ledgerId: String(withdrawIntent.entry._id),
      balanceAfter: afterWithdraw?.assets ?? '0',
      confirmedAt: new Date().toISOString(),
    };
  } catch (error) {
    const message = (error as Error).message;
    const failedLegId = depositLeg?.ledgerId;
    if (failedLegId) {
      await markFailed(failedLegId, 'CANARY_FAILED', message).catch(() => undefined);
    }
    logger.error({ event: 'earn_canary_failed', chain: options.chain, protocol: options.protocol, message });
    const report: CanaryReport = {
      version: 1,
      chain: options.chain,
      protocol: options.protocol,
      vaultId: entry.id,
      asset: entry.asset,
      amountUsd,
      status: 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      checks,
      ...(depositLeg ? { deposit: depositLeg } : {}),
      error: message,
    };
    const file = writeReport(report);
    return { report, file };
  }

  const report: CanaryReport = {
    version: 1,
    chain: options.chain,
    protocol: options.protocol,
    vaultId: entry.id,
    asset: entry.asset,
    amountUsd,
    status: checks.every(row => row.ok) ? 'passed' : 'failed',
    startedAt,
    finishedAt: new Date().toISOString(),
    checks,
    ...(depositLeg ? { deposit: depositLeg } : {}),
    ...(withdrawLeg ? { withdraw: withdrawLeg } : {}),
  };
  const file = writeReport(report);
  return { report, file };
}

export { formatPreflight };
