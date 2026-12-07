import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CANARY_AMOUNT_CAP_USD,
  VERIFIED_VAULTS,
  canaryReportPath,
  canaryReportProblems,
  chainProtocolEnablement,
  enabledChainProtocols,
  protocolEnableVar,
  validateEarnEnvironment,
} from '../src/earn';
import type { CanaryReport } from '../src/earn';
import type { EarnChain, EarnProtocol } from '../src/earn';

const PAIRS: { chain: EarnChain; protocol: EarnProtocol }[] = [
  { chain: 'ethereum', protocol: 'aave-v3' },
  { chain: 'base', protocol: 'aave-v3' },
  { chain: 'arbitrum', protocol: 'aave-v3' },
  { chain: 'ethereum', protocol: 'morpho' },
  { chain: 'base', protocol: 'morpho' },
  { chain: 'solana', protocol: 'jupiter-lend' },
  { chain: 'stellar', protocol: 'blend-v2' },
  { chain: 'arc', protocol: 'arc-erc4626' },
];

function report(overrides: Partial<CanaryReport> = {}): CanaryReport {
  const leg = {
    transactionHash: '0xhash',
    explorerUrl: 'https://basescan.org/tx/0xhash',
    ledgerId: 'ledger-1',
    balanceAfter: '10.00',
    confirmedAt: new Date().toISOString(),
  };
  return {
    version: 1,
    chain: 'base',
    protocol: 'aave-v3',
    vaultId: 'aave-v3-base-usdc',
    asset: 'USDC',
    amountUsd: 10,
    status: 'passed',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    checks: [{ name: 'preflight green', ok: true }],
    deposit: leg,
    withdraw: leg,
    ...overrides,
  };
}

function writeReport(value: CanaryReport): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'earn-enable-'));
  const file = path.join(dir, `${value.chain}__${value.protocol}.json`);
  fs.writeFileSync(file, JSON.stringify(value));
  return dir;
}

describe('earn enablement', () => {
  const original = { ...process.env };

  beforeEach(() => {
    delete process.env.EARN_DISABLED;
    delete process.env.EARN_CANARY_REPORT_DIR;
    delete process.env.EARN_CANARY_MAX_AGE_DAYS;
    for (const pair of PAIRS) delete process.env[protocolEnableVar(pair.protocol)];
  });

  afterEach(() => {
    process.env = { ...original };
  });

  test('every shipped chain/protocol pair is disabled by default', () => {
    for (const pair of PAIRS) {
      const state = chainProtocolEnablement(pair.chain, pair.protocol);
      expect(state.enabled).toBe(false);
      expect(state.reason).toContain(protocolEnableVar(pair.protocol));
    }
    expect(enabledChainProtocols()).toEqual([]);
  });

  test('every registry vault belongs to a pair that starts disabled', () => {
    for (const entry of VERIFIED_VAULTS) {
      expect(chainProtocolEnablement(entry.chain, entry.protocol).enabled).toBe(false);
    }
  });

  test('the env flag alone is not enough: a canary report is required', () => {
    process.env.EARN_ENABLE_AAVE_V3 = 'true';
    const state = chainProtocolEnablement('base', 'aave-v3');
    expect(state.enabled).toBe(false);
    expect(state.reason).toContain('no canary report');
  });

  test('a passing report for the right pair enables it', () => {
    process.env.EARN_ENABLE_AAVE_V3 = 'true';
    process.env.EARN_CANARY_REPORT_DIR = writeReport(report());
    expect(chainProtocolEnablement('base', 'aave-v3').enabled).toBe(true);
    // A different chain needs its own report.
    expect(chainProtocolEnablement('ethereum', 'aave-v3').enabled).toBe(false);
  });

  test('a failed, incomplete or over-cap report does not enable anything', () => {
    process.env.EARN_ENABLE_AAVE_V3 = 'true';
    process.env.EARN_CANARY_REPORT_DIR = writeReport(report({ status: 'failed' }));
    expect(chainProtocolEnablement('base', 'aave-v3').enabled).toBe(false);

    process.env.EARN_CANARY_REPORT_DIR = writeReport(report({ withdraw: undefined }));
    expect(chainProtocolEnablement('base', 'aave-v3').enabled).toBe(false);

    process.env.EARN_CANARY_REPORT_DIR = writeReport(report({ amountUsd: 11 }));
    expect(chainProtocolEnablement('base', 'aave-v3').enabled).toBe(false);

    process.env.EARN_CANARY_REPORT_DIR = writeReport(report({ checks: [{ name: 'x', ok: false }] }));
    expect(chainProtocolEnablement('base', 'aave-v3').enabled).toBe(false);
  });

  test('a report expires after the configured window', () => {
    const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
    process.env.EARN_ENABLE_AAVE_V3 = 'true';
    process.env.EARN_CANARY_REPORT_DIR = writeReport(report({ finishedAt: old }));
    const state = chainProtocolEnablement('base', 'aave-v3');
    expect(state.enabled).toBe(false);
    expect(state.reason).toContain('older than 30');
  });

  test('an invalid age window fails closed rather than widening', () => {
    process.env.EARN_CANARY_MAX_AGE_DAYS = 'not-a-number';
    const problems = canaryReportProblems(report(), 'base', 'aave-v3');
    expect(problems.join(' ')).toMatch(/older than 0|invalid/);
  });

  test('the canary cap is $10 and cannot be raised from the environment', () => {
    expect(CANARY_AMOUNT_CAP_USD).toBe(10);
  });

  test('boot fails closed and names the variables an enabled pair needs', () => {
    process.env.NODE_ENV = 'test';
    process.env.EARN_ENABLE_AAVE_V3 = 'true';
    process.env.EARN_CANARY_REPORT_DIR = writeReport(report());
    delete process.env.BASE_RPC_URL;
    delete process.env.BASE_BUNDLER_URL;
    expect(() => validateEarnEnvironment()).toThrow(/BASE_RPC_URL/);
    expect(() => validateEarnEnvironment()).toThrow(/BASE_BUNDLER_URL/);

    process.env.BASE_RPC_URL = 'https://base.example/rpc';
    process.env.BASE_BUNDLER_URL = 'https://bundler.example';
    expect(() => validateEarnEnvironment()).not.toThrow();
  });

  test('an invalid switch value is rejected by name', () => {
    process.env.EARN_ENABLE_MORPHO = 'yes';
    expect(() => validateEarnEnvironment()).toThrow(/EARN_ENABLE_MORPHO/);
  });

  test('the report path is derived from the configured directory', () => {
    process.env.EARN_CANARY_REPORT_DIR = '/tmp/earn-reports';
    expect(canaryReportPath('base', 'aave-v3')).toBe('/tmp/earn-reports/base__aave-v3.json');
  });
});
