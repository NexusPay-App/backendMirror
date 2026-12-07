/**
 * Preflight failure paths. Read-only: no transaction is built for broadcast and
 * no funded wallet is required.
 */
import { formatPreflight, runPreflight } from '../src/earn';
import type { PreflightReport } from '../src/earn';

const original = { ...process.env };

function clean(): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = {};
  for (const name of [
    'ETHEREUM_RPC_URL',
    'BASE_RPC_URL',
    'ARBITRUM_RPC_URL',
    'ARC_RPC_URL',
    'SOLANA_RPC_URL_MAINNET',
    'STELLAR_SOROBAN_RPC_URL_MAINNET',
    'STELLAR_USDC_SAC',
    'BASE_BUNDLER_URL',
    'EARN_CANARY_USER_ID',
    'EARN_ENABLE_AAVE_V3',
    'EARN_CANARY_REPORT_DIR',
  ]) {
    copy[name] = process.env[name];
    delete process.env[name];
  }
  return copy;
}

function restore(saved: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function find(report: PreflightReport, group: string, name: string) {
  return report.checks.find(check => check.group === group && check.name === name);
}

jest.setTimeout(120_000);

describe('earn preflight failure paths', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = clean();
  });

  afterEach(() => {
    restore(saved);
  });

  afterAll(() => {
    process.env = { ...original };
  });

  test('missing RPC, bundler, canary user and database all report red', async () => {
    const report = await runPreflight({ chains: ['base'], protocols: ['aave-v3'] });

    expect(report.ok).toBe(false);
    expect(find(report, 'rpc:base', 'RPC configured')).toMatchObject({ state: 'fail' });
    expect(find(report, 'gas:base', 'canary wallet')).toMatchObject({ state: 'fail' });
    expect(find(report, 'canary:base', 'canary holds the test amount')).toMatchObject({ state: 'fail' });
    expect(find(report, 'database', 'connected')).toMatchObject({ state: 'fail' });
    expect(find(report, 'kill-switch', 'read from database')).toMatchObject({ state: 'fail' });

    const table = formatPreflight(report);
    expect(table).toContain('FAIL');
    expect(table.split('\n')[0]).toContain('STATE');
  });

  test('an RPC without a bundler still fails the chain checks', async () => {
    process.env.BASE_RPC_URL = 'https://mainnet.base.org';
    const report = await runPreflight({ chains: ['base'], protocols: ['aave-v3'] });

    expect(find(report, 'rpc:base', 'chain id')).toMatchObject({ state: 'pass' });
    expect(find(report, 'rpc:base', 'bundler configured')).toMatchObject({ state: 'fail' });
    expect(report.ok).toBe(false);
  });

  test('an unreachable RPC is a failure, not a timeout that passes', async () => {
    // Arbitrum is used here so the client cache from the previous test cannot
    // hide the bad endpoint.
    process.env.ARBITRUM_RPC_URL = 'https://127.0.0.1:9/rpc';
    process.env.ARBITRUM_BUNDLER_URL = 'https://bundler.example';
    const report = await runPreflight({ chains: ['arbitrum'], protocols: ['aave-v3'] });
    expect(find(report, 'rpc:arbitrum', 'RPC reachable')).toMatchObject({ state: 'fail' });
    expect(report.ok).toBe(false);
  });

  test('a canary-only run does not require unrelated chains', async () => {
    const report = await runPreflight({ chains: ['base'], protocols: ['aave-v3'] });
    expect(report.checks.some(check => check.group === 'rpc:solana')).toBe(false);
    expect(report.checks.some(check => check.group === 'rpc:base')).toBe(true);
  });
});
