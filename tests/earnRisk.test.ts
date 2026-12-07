import {
  EarnRejection,
  assertDepositAllowed,
  assertWithdrawAllowed,
  depositsOpen,
  limitsFor,
} from '../src/earn';
import { VERIFIED_VAULTS } from '../src/earn';
import type { VaultRegistryEntry } from '../src/earn';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const aaveBase = VERIFIED_VAULTS.find(entry => entry.id === 'aave-v3-base-usdc') as VaultRegistryEntry;

function context(overrides: Partial<Parameters<typeof assertDepositAllowed>[0]> = {}) {
  return {
    userId: 'user-1',
    entry: aaveBase,
    amountUsd: 100,
    status: 'active' as const,
    userExposureUsd: 0,
    protocolExposureUsd: 0,
    vaultTvlUsd: 1_000,
    limits: { minDepositUsd: 10, maxUserUsd: 25_000, vaultCapUsd: 10_000, protocolCapUsd: 50_000 },
    ...overrides,
  };
}

/** Writes a passing canary report into a throwaway directory. */
function passingReportDir(overrides: Partial<{ finishedAt: string; amountUsd: number; status: string }> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'earn-risk-'));
  const leg = {
    transactionHash: '0xabc',
    explorerUrl: 'https://basescan.org/tx/0xabc',
    ledgerId: 'ledger-1',
    balanceAfter: '10.00',
    confirmedAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(dir, 'base__aave-v3.json'),
    JSON.stringify({
      version: 1,
      chain: 'base',
      protocol: 'aave-v3',
      vaultId: 'aave-v3-base-usdc',
      asset: 'USDC',
      amountUsd: overrides.amountUsd ?? 10,
      status: overrides.status ?? 'passed',
      startedAt: new Date().toISOString(),
      finishedAt: overrides.finishedAt ?? new Date().toISOString(),
      checks: [{ name: 'preflight green', ok: true }],
      deposit: leg,
      withdraw: leg,
    }),
  );
  return dir;
}

describe('earn risk controls', () => {
  const original = { ...process.env };

  afterEach(() => {
    process.env = { ...original };
  });

  test('accepts a deposit inside every limit', () => {
    expect(() => assertDepositAllowed(context())).not.toThrow();
  });

  test('rejects deposits below the minimum', () => {
    expect(() => assertDepositAllowed(context({ amountUsd: 5 }))).toThrow(EarnRejection);
    expect(() => assertDepositAllowed(context({ amountUsd: 5 }))).toThrow(/minimum/i);
  });

  test('blocks a paused vault and a low-liquidity vault', () => {
    expect(() => assertDepositAllowed(context({ status: 'paused' }))).toThrow(/paused/i);
    expect(() => assertDepositAllowed(context({ status: 'low_liquidity' }))).toThrow(/liquidity/i);
  });

  test('enforces the per-user, per-vault and per-protocol caps', () => {
    expect(() => assertDepositAllowed(context({ userExposureUsd: 24_950 }))).toThrow(/per-user/i);
    expect(() => assertDepositAllowed(context({ vaultTvlUsd: 9_950 }))).toThrow(/vault/i);
    expect(() => assertDepositAllowed(context({ protocolExposureUsd: 49_950 }))).toThrow(/protocol/i);
  });

  test('withdrawals are blocked only when the vault is paused', () => {
    expect(() => assertWithdrawAllowed('active')).not.toThrow();
    expect(() => assertWithdrawAllowed('low_liquidity')).not.toThrow();
    expect(() => assertWithdrawAllowed('paused')).toThrow(EarnRejection);
  });

  test('deposits are closed by default even for a healthy vault', () => {
    delete process.env.EARN_ENABLE_AAVE_V3;
    delete process.env.EARN_CANARY_REPORT_DIR;
    expect(depositsOpen('active', new Set(), 'base', 'aave-v3', 'aave-v3-base-usdc')).toBe(false);
  });

  test('a protocol opens only with its env flag and a passing canary report', () => {
    process.env.EARN_CANARY_REPORT_DIR = passingReportDir();
    process.env.EARN_ENABLE_AAVE_V3 = 'true';
    expect(depositsOpen('active', new Set(), 'base', 'aave-v3', 'aave-v3-base-usdc')).toBe(true);
  });

  test('kill switches close deposits but not reads', () => {
    process.env.EARN_CANARY_REPORT_DIR = passingReportDir();
    process.env.EARN_ENABLE_AAVE_V3 = 'true';
    const open = (disabled: Set<string>, chain: 'base' | 'ethereum' = 'base') =>
      depositsOpen('active', disabled, chain, 'aave-v3', 'aave-v3-base-usdc');

    expect(open(new Set())).toBe(true);
    expect(open(new Set(['protocol:aave-v3']))).toBe(false);
    expect(open(new Set(['vault:aave-v3-base-usdc']))).toBe(false);
    expect(open(new Set(['earn:global']))).toBe(false);
    process.env.EARN_KILL_SWITCH = 'morpho';
    expect(open(new Set())).toBe(true);
    delete process.env.EARN_KILL_SWITCH;
    process.env.EARN_KILL_SWITCH = 'aave-v3';
    expect(open(new Set())).toBe(false);
  });

  test('per-vault caps can be raised without a deploy', () => {
    process.env.EARN_VAULT_CAP_AAVE_V3_BASE_USDC = '4200';
    expect(limitsFor(aaveBase).vaultCapUsd).toBe(4200);
  });
});
