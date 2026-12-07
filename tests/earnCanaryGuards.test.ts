import {
  CanaryRefused,
  assertVaultUsable,
  canaryAmount,
  canaryVault,
  parseCanaryArgs,
  runCanary,
} from '../src/earn';
import type { PreflightReport, VaultSnapshot } from '../src/earn';

const green: PreflightReport = {
  ok: true,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  checks: [{ group: 'rpc:base', name: 'chain id', state: 'pass', detail: '8453' }],
};

const red: PreflightReport = {
  ok: false,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  checks: [{ group: 'rpc:base', name: 'chain id', state: 'fail', detail: 'received 1' }],
};

function snapshot(overrides: Partial<VaultSnapshot> = {}): VaultSnapshot {
  return {
    id: 'aave-v3-base-usdc',
    chain: 'base',
    protocol: 'aave-v3',
    protocolName: 'Aave V3',
    name: 'Aave V3 USDC',
    asset: 'USDC',
    vaultAddress: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
    status: 'active',
    apy: { base: 4, incentive: 0, total: 4, variable: true },
    tvlUsd: 1_000_000,
    availableLiquidityUsd: 900_000,
    sourceUrl: 'https://docs.aave.com',
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('earn canary guards (no transactions are broadcast)', () => {
  const original = { ...process.env };

  afterEach(() => {
    process.env = { ...original };
  });

  test('parses a supported chain/protocol pair', () => {
    expect(parseCanaryArgs(['--chain', 'base', '--protocol', 'aave-v3'])).toEqual({
      chain: 'base',
      protocol: 'aave-v3',
      amountUsd: 10,
    });
    expect(parseCanaryArgs(['--chain=stellar', '--protocol=blend-v2']).chain).toBe('stellar');
  });

  test('rejects unknown chains, protocols and stray arguments', () => {
    expect(() => parseCanaryArgs(['--chain', 'solanaa', '--protocol', 'aave-v3'])).toThrow(CanaryRefused);
    expect(() => parseCanaryArgs(['--chain', 'base', '--protocol', 'compound'])).toThrow(CanaryRefused);
    expect(() => parseCanaryArgs(['--chain', 'base', '--protocol'])).toThrow(CanaryRefused);
    expect(() => parseCanaryArgs(['oops', '--chain', 'base', '--protocol', 'aave-v3'])).toThrow(
      CanaryRefused,
    );
  });

  test('caps the amount at $10 and never silently trims it', () => {
    expect(canaryAmount()).toBe(10);
    expect(canaryAmount('10')).toBe(10);
    expect(canaryAmount('4.5')).toBe(4.5);
    expect(() => canaryAmount('10.01')).toThrow(/\$10/);
    expect(() => canaryAmount('1000')).toThrow(CanaryRefused);
    expect(() => canaryAmount('0')).toThrow(CanaryRefused);
    expect(() => parseCanaryArgs(['--chain', 'base', '--protocol', 'aave-v3', '--amount', '50'])).toThrow(
      CanaryRefused,
    );
  });

  test('refuses a pair that has no verified vault', () => {
    expect(() => canaryVault('arbitrum', 'morpho')).toThrow(CanaryRefused);
    expect(canaryVault('arc', 'arc-erc4626').id).toBe('arc-erc4626-arc-usdc');
  });

  test('refuses a paused or low-liquidity vault', () => {
    expect(() => assertVaultUsable(snapshot())).not.toThrow();
    expect(() => assertVaultUsable(snapshot({ status: 'paused' }))).toThrow(/paused/);
    expect(() => assertVaultUsable(snapshot({ status: 'low_liquidity' }))).toThrow(/low_liquidity/);
  });

  test('refuses to start when preflight is red, before touching the ledger', async () => {
    await expect(
      runCanary({ chain: 'base', protocol: 'aave-v3', amountUsd: 10, preflight: red }),
    ).rejects.toThrow(/Preflight is red/);
  });

  test('refuses to start without a canary user', async () => {
    delete process.env.EARN_CANARY_USER_ID;
    await expect(
      runCanary({ chain: 'base', protocol: 'aave-v3', amountUsd: 10, preflight: green }),
    ).rejects.toThrow(/EARN_CANARY_USER_ID/);
  });

  test('refuses to start with a malformed canary user id', async () => {
    await expect(
      runCanary({ chain: 'base', protocol: 'aave-v3', amountUsd: 10, preflight: green, userId: 'nope' }),
    ).rejects.toThrow(/EARN_CANARY_USER_ID must be a Mongo _id/);
  });
});
