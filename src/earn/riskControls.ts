import type { EarnAsset, EarnChain, EarnProtocol, VaultStatus } from './types';
import type { VaultRegistryEntry } from './vaultRegistry';
import { EarnControl } from '../models/earnControl';
import { chainProtocolEnablement } from './enablement';

/**
 * Deposit/withdraw guard rails.
 *
 * Every limit is configurable without a deploy and fails closed. On top of the
 * numeric caps sits the enablement gate: a chain/protocol ships disabled and
 * only opens with an env flag plus a passing canary report
 * (`enablement.ts`). A missing allowlist entry, an unreadable kill switch or an
 * unknown protocol therefore blocks the action instead of letting it through.
 */

export type EarnRejectionCode =
  | 'EARN_DISABLED'
  | 'PROTOCOL_NOT_ENABLED'
  | 'BETA_ACCESS_REQUIRED'
  | 'PROTOCOL_PAUSED'
  | 'VAULT_PAUSED'
  | 'VAULT_UNAVAILABLE'
  | 'LOW_LIQUIDITY'
  | 'BELOW_MINIMUM'
  | 'ABOVE_USER_LIMIT'
  | 'ABOVE_VAULT_CAP'
  | 'ABOVE_PROTOCOL_CAP'
  | 'INVALID_AMOUNT'
  | 'INVALID_REQUEST'
  | 'DISCLOSURE_NOT_ACKNOWLEDGED';

export class EarnRejection extends Error {
  constructor(
    readonly code: EarnRejectionCode,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'EarnRejection';
  }
}

const DEFAULT_MIN_DEPOSIT_USD = 10;
const DEFAULT_MAX_USER_USD = 25_000;
const DEFAULT_PROTOCOL_CAP_USD = 50_000;

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function envKey(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

export function earnEnabled(): boolean {
  return process.env.EARN_DISABLED !== 'true';
}

function envKillSwitch(): string[] {
  return (process.env.EARN_KILL_SWITCH || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
}

function killSwitchKeys(protocol: EarnProtocol, vaultId?: string): string[] {
  return [`protocol:${protocol}`, ...(vaultId ? [`vault:${vaultId}`] : [])];
}

/** Reads the database kill switches. Callers must tolerate an unavailable DB. */
export async function loadDisabledControls(): Promise<Set<string>> {
  const rows = await EarnControl.find({ disabled: true }).select('key').lean<{ key: string }[]>();
  return new Set(rows.map(row => row.key));
}

/** Turns a kill switch on or off without a deploy. */
export async function setKillSwitch(
  key: 'earn:global' | `protocol:${EarnProtocol}` | `vault:${string}`,
  disabled: boolean,
  actor: string,
  reason?: string,
) {
  if (!disabled) {
    await EarnControl.deleteOne({ key });
    return { key, disabled: false };
  }
  await EarnControl.updateOne(
    { key },
    { $set: { disabled: true, reason, updatedBy: actor } },
    { upsert: true },
  );
  return { key, disabled: true, reason };
}

/**
 * Throws when Earn, a protocol or a vault is switched off, or when the
 * chain/protocol has not been enabled after a passing canary.
 * `disabled` is passed in so callers share one database read per request.
 */
export function assertEarnActive(
  chain: EarnChain,
  protocol: EarnProtocol,
  vaultId: string | undefined,
  disabled: Set<string> = new Set(),
): void {
  if (!earnEnabled()) {
    throw new EarnRejection('EARN_DISABLED', 'Earn is temporarily unavailable.', 503);
  }
  if (disabled.has('earn:global')) {
    throw new EarnRejection('EARN_DISABLED', 'Earn is temporarily unavailable.', 503);
  }
  const enablement = chainProtocolEnablement(chain, protocol);
  if (!enablement.enabled) {
    throw new EarnRejection(
      'PROTOCOL_NOT_ENABLED',
      `${protocol} on ${chain} is not enabled yet. ${enablement.reason ?? ''}`.trim(),
      503,
    );
  }
  const envSwitches = envKillSwitch();
  if (
    envSwitches.includes('all') ||
    envSwitches.includes(protocol) ||
    killSwitchKeys(protocol, vaultId).some(key => disabled.has(key))
  ) {
    throw new EarnRejection(
      'PROTOCOL_PAUSED',
      'New Earn deposits are paused for this protocol. Withdrawals remain available.',
      503,
    );
  }
}

/** Beta allowlist. Without one, only non-production environments stay open. */
export function betaAccessAllowed(userId: string): boolean {
  if (process.env.EARN_BETA_OPEN === 'true') return true;
  const raw = process.env.EARN_BETA_ALLOWLIST?.trim();
  if (!raw) return process.env.NODE_ENV !== 'production';
  return raw
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
    .includes(userId);
}

export function assertBetaAccess(userId: string): void {
  if (!betaAccessAllowed(userId)) {
    throw new EarnRejection(
      'BETA_ACCESS_REQUIRED',
      'Earn is in closed beta. Your account has not been enabled yet.',
      403,
    );
  }
}

export interface EarnLimits {
  minDepositUsd: number;
  maxUserUsd: number;
  vaultCapUsd: number;
  protocolCapUsd: number;
}

export function limitsFor(entry: VaultRegistryEntry): EarnLimits {
  const key = envKey(entry.id);
  const protocolKey = envKey(entry.protocol);
  return {
    minDepositUsd: positiveNumber(process.env.EARN_MIN_DEPOSIT_USD, DEFAULT_MIN_DEPOSIT_USD),
    maxUserUsd: positiveNumber(process.env.EARN_USER_MAX_USD, DEFAULT_MAX_USER_USD),
    vaultCapUsd: positiveNumber(
      process.env[`EARN_VAULT_CAP_${key}`],
      entry.depositCap,
    ),
    protocolCapUsd: positiveNumber(
      process.env[`EARN_PROTOCOL_CAP_${protocolKey}`],
      DEFAULT_PROTOCOL_CAP_USD,
    ),
  };
}

export interface DepositContext {
  userId: string;
  entry: VaultRegistryEntry;
  amountUsd: number;
  status: VaultStatus;
  /** Current value the user already holds in this vault, in USD. */
  userExposureUsd: number;
  /** Current value held by all NexusPay users in this protocol, in USD. */
  protocolExposureUsd: number;
  /** Current total value in the vault, in USD. */
  vaultTvlUsd: number;
  limits: EarnLimits;
}

/**
 * Pure deposit guard. Throws the first rejection instead of silently trimming
 * the amount, so the confirmation screen always matches what will execute.
 */
export function assertDepositAllowed(context: DepositContext): void {
  const { amountUsd, status, limits } = context;
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    throw new EarnRejection('INVALID_AMOUNT', 'Enter an amount greater than zero.');
  }
  if (status === 'paused') {
    throw new EarnRejection('VAULT_PAUSED', 'This vault is paused. Deposits are disabled.', 409);
  }
  if (status === 'low_liquidity') {
    throw new EarnRejection(
      'LOW_LIQUIDITY',
      'This vault has low available liquidity. Deposits are paused until it recovers.',
      409,
    );
  }
  if (amountUsd < limits.minDepositUsd) {
    throw new EarnRejection(
      'BELOW_MINIMUM',
      `The minimum Earn deposit is $${limits.minDepositUsd.toFixed(2)}.`,
    );
  }
  if (context.userExposureUsd + amountUsd > limits.maxUserUsd) {
    throw new EarnRejection(
      'ABOVE_USER_LIMIT',
      `Your Earn balance would exceed the $${limits.maxUserUsd.toLocaleString()} per-user limit.`,
      409,
    );
  }
  if (context.vaultTvlUsd + amountUsd > limits.vaultCapUsd) {
    throw new EarnRejection(
      'ABOVE_VAULT_CAP',
      `This vault has reached its beta deposit cap of $${limits.vaultCapUsd.toLocaleString()}.`,
      409,
    );
  }
  if (context.protocolExposureUsd + amountUsd > limits.protocolCapUsd) {
    throw new EarnRejection(
      'ABOVE_PROTOCOL_CAP',
      `${context.entry.protocolName} has reached its protocol beta deposit cap of $${limits.protocolCapUsd.toLocaleString()}.`,
      409,
    );
  }
}

export function assertWithdrawAllowed(status: VaultStatus): void {
  if (status === 'paused') {
    throw new EarnRejection('VAULT_PAUSED', 'This vault is paused. Withdrawals are unavailable.', 409);
  }
}

/**
 * A protocol kill switch blocks new deposits, not withdrawals. Only a global
 * Earn disable stops money from leaving a vault.
 */
export function assertWithdrawalsOpen(disabled: Set<string> = new Set()): void {
  if (!earnEnabled() || disabled.has('earn:global')) {
    throw new EarnRejection('EARN_DISABLED', 'Earn is temporarily unavailable.', 503);
  }
}

/**
 * Why deposits are closed for a vault, or `null` when they are open. Used by the
 * API/UI so the message is specific (not enabled, paused, low liquidity, kill
 * switch) instead of a generic disabled button.
 */
export function depositBlockReason(
  status: VaultStatus,
  disabled: Set<string>,
  chain: EarnChain,
  protocol: EarnProtocol,
  vaultId?: string,
): string | null {
  if (!earnEnabled() || disabled.has('earn:global')) return 'Earn is temporarily unavailable.';
  const enablement = chainProtocolEnablement(chain, protocol);
  if (!enablement.enabled) return enablement.reason ?? 'This protocol is not enabled yet.';
  if (envKillSwitch().some(value => value === 'all' || value === protocol)) {
    return 'New deposits are paused for this protocol.';
  }
  if (killSwitchKeys(protocol, vaultId).some(key => disabled.has(key))) {
    return 'New deposits are paused for this protocol.';
  }
  if (status === 'paused') return 'This vault is paused.';
  if (status === 'low_liquidity') return 'This vault has low available liquidity.';
  return null;
}

/** True when a vault can accept new deposits, for the UI and monitoring. */
export function depositsOpen(
  status: VaultStatus,
  disabled: Set<string>,
  chain: EarnChain,
  protocol: EarnProtocol,
  vaultId?: string,
): boolean {
  return depositBlockReason(status, disabled, chain, protocol, vaultId) === null;
}

/** Snapshot of the rules the UI should show. Never contains secrets. */
export function riskPolicy(entry: VaultRegistryEntry) {
  return {
    betaOnly: process.env.EARN_BETA_OPEN !== 'true' && !!process.env.EARN_BETA_ALLOWLIST,
    ...limitsFor(entry),
    assets: [entry.asset] as EarnAsset[],
    chain: entry.chain as EarnChain,
  };
}
