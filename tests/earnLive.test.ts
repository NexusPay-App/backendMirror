/**
 * Live adapter tests.
 *
 * These are read-only calls to mainnet RPCs and official protocol APIs: no mock
 * servers, no fixtures, no recorded payloads. They fail when a protocol is
 * unreachable, which is the point — a stale or fake number must not ship.
 *
 * The public endpoints below are test fixtures only; production requires the
 * variables named in `.env.example` (enforced by `validateEarnEnvironment`).
 */
process.env.ETHEREUM_RPC_URL ??= 'https://ethereum-rpc.publicnode.com';
process.env.BASE_RPC_URL ??= 'https://mainnet.base.org';
process.env.ARBITRUM_RPC_URL ??= 'https://arbitrum-one-rpc.publicnode.com';
process.env.ARC_RPC_URL ??= 'https://rpc.mainnet.arc.io';
process.env.SOLANA_RPC_URL_MAINNET ??= 'https://api.mainnet-beta.solana.com';
process.env.STELLAR_SOROBAN_RPC_URL_MAINNET ??= 'https://mainnet.sorobanrpc.com';
process.env.STELLAR_USDC_SAC ??= 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { earnAdapters, registerEarnAdapters, VERIFIED_VAULTS } from '../src/earn';
import type { VaultSnapshot } from '../src/earn';

jest.setTimeout(180_000);

registerEarnAdapters();

const byProtocol = (protocol: string) =>
  VERIFIED_VAULTS.filter(entry => entry.protocol === protocol);

describe('live vault reads (mainnet)', () => {
  test.each(byProtocol('aave-v3').map(entry => [entry.id, entry.chain] as const))(
    'Aave V3 %s reads a live reserve on %s',
    async (vaultId, chain) => {
      const vault = await earnAdapters.require(chain, 'aave-v3').getVault(vaultId);
      expect(vault.vaultAddress).toBe(VERIFIED_VAULTS.find(entry => entry.id === vaultId)!.vaultAddress);
      expect(['active', 'low_liquidity']).toContain(vault.status);
      expect(vault.apy.variable).toBe(true);
      expect(vault.apy.base).toBeGreaterThan(0);
      expect(vault.tvlUsd).toBeGreaterThan(1_000_000);
      expect(vault.availableLiquidityUsd).not.toBeNull();
      expect(vault.availableLiquidityUsd!).toBeLessThanOrEqual(vault.tvlUsd * 1.01);
    },
  );

  test.each(byProtocol('morpho').map(entry => [entry.id, entry.chain] as const))(
    'Morpho %s reads live vault state on %s',
    async (vaultId, chain) => {
      const vault = await earnAdapters.require(chain, 'morpho').getVault(vaultId);
      expect(vault.status).toBe('active');
      expect(vault.apy.total).toBeGreaterThan(0);
      expect(vault.tvlUsd).toBeGreaterThan(0);
      // Morpho publishes no scalar liquidity figure; the adapter must say so.
      expect(vault.availableLiquidityUsd).toBeNull();
    },
  );

  test.each(byProtocol('jupiter-lend').map(entry => [entry.id, entry.asset] as const))(
    'Jupiter Lend %s reads a live rate for %s',
    async (vaultId, asset) => {
      const vault = await earnAdapters.require('solana', 'jupiter-lend').getVault(vaultId);
      expect(vault.asset).toBe(asset);
      expect(vault.status).toBe('active');
      expect(vault.apy.total).toBeGreaterThan(0);
      expect(vault.tvlUsd).toBeGreaterThan(1_000_000);
    },
  );

  test('Blend V2 reads the live Fixed pool', () => {
    // @blend-capital/blend-sdk depends on an ESM-only package that Jest's CJS
    // runtime cannot require on Node 22. The probe runs the same adapter under
    // real Node, against the same mainnet Soroban RPC.
    const output = execFileSync('npx', ['tsx', path.join('tests', 'support', 'blendLiveProbe.ts')], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: process.env,
      timeout: 120_000,
    });
    const vault = JSON.parse(output) as VaultSnapshot;
    expect(vault.id).toBe('blend-v2-stellar-fixed-usdc');
    expect(vault.status).toBe('active');
    expect(vault.tvlUsd).toBeGreaterThan(0);
    expect(vault.apy.total).toBeGreaterThan(0);
    expect(vault.availableLiquidityUsd).not.toBeNull();
    expect(vault.availableLiquidityUsd!).toBeLessThanOrEqual(vault.tvlUsd);
  });

  test.each(byProtocol('arc-erc4626').map(entry => [entry.id, entry.asset] as const))(
    'Arc ERC-4626 %s reads live vault state on Arc mainnet for %s',
    async (vaultId, asset) => {
      const vault = await earnAdapters.require('arc', 'arc-erc4626').getVault(vaultId);
      expect(vault.asset).toBe(asset);
      // Status comes from the on-chain maxDeposit() read only: never assumed
      // open, and never reported active without that read succeeding.
      expect(['active', 'paused']).toContain(vault.status);
      // ERC-4626 publishes no rate, so the adapter must report none.
      expect(vault.apy).toBeNull();
      expect(vault.tvlUsd).toBeGreaterThan(0);
      expect(vault.availableLiquidityUsd).toBeNull();
    },
  );

  test('every registry vault is served by a registered adapter', () => {
    for (const entry of VERIFIED_VAULTS) {
      expect(earnAdapters.get(entry.chain, entry.protocol)).toBeDefined();
    }
  });

  test('the Arc vault rejects a deposit from a user with no wallet', async () => {
    await expect(
      earnAdapters.require('arc', 'arc-erc4626').prepareDeposit({
        userId: '000000000000000000000000',
        vaultId: 'arc-erc4626-arc-usdc',
        amount: '10',
        idempotencyKey: 'earn:live-test',
      }),
    ).rejects.toThrow();
  });
});
