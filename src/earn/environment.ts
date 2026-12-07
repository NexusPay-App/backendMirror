import type { EarnChain, EarnProtocol } from './types';
import { VERIFIED_VAULTS } from './vaultRegistry';
import { enabledChainProtocols, protocolEnableVar } from './enablement';
import type { EarnAsset } from './types';

/**
 * Earn environment contract.
 *
 * Nothing here has a silent fallback. A variable that Earn needs to move money
 * is either present and valid, or boot fails naming it. Because every pair
 * ships disabled, the required set grows only when a pair is enabled — the
 * canary report and the env flag are the two intentional steps that unlock it.
 */

const CHAIN_RPC_ENV: Readonly<Record<EarnChain, string>> = Object.freeze({
  ethereum: 'ETHEREUM_RPC_URL',
  base: 'BASE_RPC_URL',
  arbitrum: 'ARBITRUM_RPC_URL',
  arc: 'ARC_RPC_URL',
  solana: 'SOLANA_RPC_URL_MAINNET',
  stellar: 'STELLAR_SOROBAN_RPC_URL_MAINNET',
});

const CHAIN_BUNDLER_ENV: Partial<Record<EarnChain, string>> = Object.freeze({
  ethereum: 'ETHEREUM_BUNDLER_URL',
  base: 'BASE_BUNDLER_URL',
  arbitrum: 'ARBITRUM_BUNDLER_URL',
  arc: 'ARC_BUNDLER_URL',
});

const VALID_DECIMALS: Readonly<Record<EarnAsset, readonly number[]>> = Object.freeze({
  USDC: [6],
  USDT: [6],
  EURC: [6],
});

export interface EarnEnvIssue {
  variable: string;
  problem: string;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Variables Earn needs for one enabled chain. */
export function chainRequirements(chain: EarnChain): string[] {
  const required = [CHAIN_RPC_ENV[chain]];
  const bundler = CHAIN_BUNDLER_ENV[chain];
  if (bundler) required.push(bundler);
  if (chain === 'stellar') required.push('STELLAR_USDC_SAC');
  return required;
}

/** Every variable that must be present for the enabled pairs. */
export function requiredEarnEnv(now: Date = new Date()): string[] {
  if (process.env.EARN_DISABLED === 'true') return [];
  const enabled = enabledChainProtocols(now);
  const required = new Set<string>();
  for (const pair of enabled) {
    for (const name of chainRequirements(pair.chain)) required.add(name);
  }
  if (enabled.length > 0 && process.env.NODE_ENV === 'production') {
    required.add('EARN_CANARY_REPORT_DIR');
    if (process.env.EARN_BETA_OPEN !== 'true') required.add('EARN_BETA_ALLOWLIST');
  }
  return [...required].sort();
}

const ENUM_VARS: readonly { name: string; values: readonly string[] }[] = Object.freeze([
  { name: 'EARN_DISABLED', values: ['true', 'false'] },
  { name: 'EARN_BETA_OPEN', values: ['true', 'false'] },
  ...(
    [
      'aave-v3',
      'morpho',
      'jupiter-lend',
      'blend-v2',
      'arc-erc4626',
    ] as EarnProtocol[]
  ).map(protocol => ({ name: protocolEnableVar(protocol), values: ['true', 'false'] })),
]);

const NUMERIC_VARS = [
  'EARN_MIN_DEPOSIT_USD',
  'EARN_USER_MAX_USD',
  'EARN_LARGE_WITHDRAWAL_USD',
  'EARN_RECONCILE_INTERVAL_MS',
  'EARN_CANARY_MAX_AGE_DAYS',
];

/** Every mismatch between the environment and what Earn requires. */
export function earnEnvironmentIssues(now: Date = new Date()): EarnEnvIssue[] {
  const issues: EarnEnvIssue[] = [];

  for (const { name, values } of ENUM_VARS) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') continue;
    if (!values.includes(raw)) {
      issues.push({ variable: name, problem: `must be one of ${values.join(', ')} (received "${raw}")` });
    }
  }

  for (const name of NUMERIC_VARS) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') continue;
    if (!Number.isFinite(Number(raw)) || Number(raw) < 0) {
      issues.push({ variable: name, problem: `must be a non-negative number (received "${raw}")` });
    }
  }

  const depeg = process.env.EARN_DEPEG_THRESHOLD;
  if (depeg !== undefined && depeg !== '') {
    const parsed = Number(depeg);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
      issues.push({ variable: 'EARN_DEPEG_THRESHOLD', problem: 'must be a fraction between 0 and 1' });
    }
  }

  for (const pair of enabledChainProtocols(now)) {
    for (const name of chainRequirements(pair.chain)) {
      const value = process.env[name]?.trim();
      if (!value) {
        issues.push({
          variable: name,
          problem: `is required because ${pair.protocol} on ${pair.chain} is enabled`,
        });
        continue;
      }
      if (!isHttpUrl(value)) {
        issues.push({ variable: name, problem: 'must be an http(s) URL' });
      }
    }
  }

  if (process.env.NODE_ENV === 'production') {
    const enabled = enabledChainProtocols(now);
    if (enabled.length > 0) {
      if (!process.env.EARN_CANARY_REPORT_DIR?.trim()) {
        issues.push({
          variable: 'EARN_CANARY_REPORT_DIR',
          problem: 'must point at the directory that holds canary reports in production',
        });
      }
      if (process.env.EARN_BETA_OPEN !== 'true' && !process.env.EARN_BETA_ALLOWLIST?.trim()) {
        issues.push({
          variable: 'EARN_BETA_ALLOWLIST',
          problem: 'must list the beta user ids (or set EARN_BETA_OPEN=true explicitly)',
        });
      }
    }
  }

  return issues;
}

/**
 * Fail-closed boot gate. Throws one error naming every offending variable so an
 * operator fixes the whole list at once. Called from `validateEnvironment()`.
 */
export function validateEarnEnvironment(): void {
  const issues = earnEnvironmentIssues();
  if (issues.length === 0) return;
  const detail = issues.map(issue => `${issue.variable} ${issue.problem}`).join('; ');
  throw new Error(`Earn configuration is incomplete: ${detail}`);
}

/** Registry chains that actually serve at least one vault. */
export function registryChains(): EarnChain[] {
  return [...new Set(VERIFIED_VAULTS.map(entry => entry.chain))];
}

export function chainRpcVar(chain: EarnChain): string {
  return CHAIN_RPC_ENV[chain];
}

export function chainBundlerVar(chain: EarnChain): string | undefined {
  return CHAIN_BUNDLER_ENV[chain];
}

export { VALID_DECIMALS };
