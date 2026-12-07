import fs from 'node:fs';
import path from 'node:path';
import type { EarnChain, EarnProtocol } from './types';

/**
 * Protocol enablement.
 *
 * Every chain/protocol pair ships **disabled**. Turning one on needs two
 * independent things:
 *
 * 1. the explicit env flag `EARN_ENABLE_<PROTOCOL>=true`, and
 * 2. a passing canary report for that exact chain/protocol, written by
 *    `npm run earn:canary`.
 *
 * A missing, unreadable, failed, incomplete or expired report keeps the pair
 * closed. There is no default-on path and no way to skip the report from the
 * running API.
 */

/** Absolute ceiling for a canary run, in USD. Cannot be raised by flag. */
export const CANARY_AMOUNT_CAP_USD = 10;

const DEFAULT_CANARY_MAX_AGE_DAYS = 30;

const ENABLE_ENV: Readonly<Record<EarnProtocol, string>> = Object.freeze({
  'aave-v3': 'EARN_ENABLE_AAVE_V3',
  morpho: 'EARN_ENABLE_MORPHO',
  'jupiter-lend': 'EARN_ENABLE_JUPITER_LEND',
  'blend-v2': 'EARN_ENABLE_BLEND_V2',
  'arc-erc4626': 'EARN_ENABLE_ARC_ERC4626',
});

export function protocolEnableVar(protocol: EarnProtocol): string {
  return ENABLE_ENV[protocol];
}

export function canaryReportDir(): string {
  const configured = process.env.EARN_CANARY_REPORT_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.resolve(process.cwd(), 'var/earn-canary');
}

export interface CanaryCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface CanaryLeg {
  transactionHash: string;
  explorerUrl: string;
  ledgerId: string;
  /** Position in whole asset units after the leg settled. */
  balanceAfter: string;
  confirmedAt: string;
}

export interface CanaryReport {
  version: 1;
  chain: EarnChain;
  protocol: EarnProtocol;
  vaultId: string;
  asset: string;
  amountUsd: number;
  status: 'passed' | 'failed';
  startedAt: string;
  finishedAt: string;
  checks: CanaryCheck[];
  deposit?: CanaryLeg;
  withdraw?: CanaryLeg;
  error?: string;
}

export function canaryReportPath(chain: EarnChain, protocol: EarnProtocol): string {
  return path.join(canaryReportDir(), `${chain}__${protocol}.json`);
}

/** Reads a report from disk. Never throws: a broken file is a missing report. */
export function readCanaryReport(chain: EarnChain, protocol: EarnProtocol): CanaryReport | null {
  try {
    const raw = fs.readFileSync(canaryReportPath(chain, protocol), 'utf8');
    return JSON.parse(raw) as CanaryReport;
  } catch {
    return null;
  }
}

function maxAgeDays(): number {
  const raw = process.env.EARN_CANARY_MAX_AGE_DAYS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_CANARY_MAX_AGE_DAYS;
  const parsed = Number(raw);
  // An unreadable window must fail closed, not silently widen.
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed;
}

/**
 * Reasons a report cannot be used to enable a pair. An empty array means the
 * report is a valid pass for this chain/protocol at `now`.
 */
export function canaryReportProblems(
  report: CanaryReport | null,
  chain: EarnChain,
  protocol: EarnProtocol,
  now: Date = new Date(),
): string[] {
  if (!report) return ['no canary report is on file'];
  const problems: string[] = [];
  if (report.version !== 1) problems.push(`unsupported report version ${String(report.version)}`);
  if (report.chain !== chain) problems.push(`report is for chain ${String(report.chain)}`);
  if (report.protocol !== protocol) problems.push(`report is for protocol ${String(report.protocol)}`);
  if (report.status !== 'passed') problems.push(`report status is ${String(report.status)}`);
  if (!report.vaultId) problems.push('report names no vault');
  if (!Array.isArray(report.checks) || report.checks.length === 0) {
    problems.push('report contains no checks');
  } else if (report.checks.some(check => !check.ok)) {
    problems.push('report contains failed checks');
  }
  if (!report.deposit?.transactionHash || !report.deposit.ledgerId) {
    problems.push('report has no confirmed deposit');
  }
  if (!report.withdraw?.transactionHash || !report.withdraw.ledgerId) {
    problems.push('report has no confirmed withdrawal');
  }
  if (!Number.isFinite(report.amountUsd) || report.amountUsd <= 0 || report.amountUsd > CANARY_AMOUNT_CAP_USD) {
    problems.push(`report amount is not within the $${CANARY_AMOUNT_CAP_USD} cap`);
  }
  const finished = Date.parse(report.finishedAt);
  if (!Number.isFinite(finished)) {
    problems.push('report has no valid finish time');
  } else {
    const ageDays = (now.getTime() - finished) / 86_400_000;
    const window = maxAgeDays();
    if (!(window > 0) || ageDays > window) {
      problems.push(`report is older than ${window} day(s) or the window is invalid`);
    }
    if (ageDays < -1) problems.push('report finish time is in the future');
  }
  return problems;
}

export interface EnablementState {
  enabled: boolean;
  /** Human-readable reason the pair is closed, or `null` when enabled. */
  reason: string | null;
}

/**
 * Whether deposits may open for one chain/protocol. Kill switches are layered
 * on top of this in `riskControls.ts`; this function only answers the
 * "shipped off, canary-gated" question.
 */
export function chainProtocolEnablement(
  chain: EarnChain,
  protocol: EarnProtocol,
  now: Date = new Date(),
): EnablementState {
  const envName = protocolEnableVar(protocol);
  if (process.env[envName] !== 'true') {
    return { enabled: false, reason: `Set ${envName}=true after a passing canary.` };
  }
  const problems = canaryReportProblems(readCanaryReport(chain, protocol), chain, protocol, now);
  if (problems.length > 0) {
    return {
      enabled: false,
      reason: `Run \`npm run earn:canary -- --chain ${chain} --protocol ${protocol}\`: ${problems.join('; ')}.`,
    };
  }
  return { enabled: true, reason: null };
}

/** Every chain/protocol pair that is currently enabled. */
export function enabledChainProtocols(now: Date = new Date()): { chain: EarnChain; protocol: EarnProtocol }[] {
  const pairs: { chain: EarnChain; protocol: EarnProtocol }[] = [
    { chain: 'ethereum', protocol: 'aave-v3' },
    { chain: 'base', protocol: 'aave-v3' },
    { chain: 'arbitrum', protocol: 'aave-v3' },
    { chain: 'ethereum', protocol: 'morpho' },
    { chain: 'base', protocol: 'morpho' },
    { chain: 'solana', protocol: 'jupiter-lend' },
    { chain: 'stellar', protocol: 'blend-v2' },
    { chain: 'arc', protocol: 'arc-erc4626' },
  ];
  return pairs.filter(pair => chainProtocolEnablement(pair.chain, pair.protocol, now).enabled);
}
