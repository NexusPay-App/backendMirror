/**
 * Gas handling against real RPCs.
 *
 * The estimate and the "gas short" decision are read from the live chain; the
 * shortfall case uses a wallet with no balance, which is exactly what a new user
 * hits. Nothing is signed.
 */
process.env.ETHEREUM_RPC_URL ??= 'https://ethereum-rpc.publicnode.com';
process.env.BASE_RPC_URL ??= 'https://mainnet.base.org';
process.env.ARBITRUM_RPC_URL ??= 'https://arbitrum-one-rpc.publicnode.com';
process.env.ARC_RPC_URL ??= 'https://rpc.mainnet.arc.io';

import { encodeFunctionData, erc20Abi, maxUint256, type Address } from 'viem';
import {
  ARC_MAX_FEE_FLOOR,
  checkGasCoverage,
  estimateEvmGas,
  formatWei,
  gasShortMessage,
  nativeBalance,
  VERIFIED_VAULTS,
} from '../src/earn';
import { stablecoinAddress } from '../src/earn/evm';
import type { EarnChain } from '../src/earn';

jest.setTimeout(120_000);

/** A fresh address that has never held anything, so the shortfall is real. */
const EMPTY_WALLET = `0x${'9f'.repeat(20)}` as Address;

const EVM_CHAINS: EarnChain[] = ['ethereum', 'base', 'arbitrum', 'arc'];

function approveOnly(chain: EarnChain) {
  const entry = VERIFIED_VAULTS.find(vault => vault.chain === chain && vault.asset === 'USDC')!;
  return {
    chain,
    kind: 'evm' as const,
    to: stablecoinAddress(chain, 'USDC'),
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [entry.vaultAddress as Address, maxUint256],
    }),
    value: '0',
  };
}

describe('gas messages', () => {
  test.each([
    ['arc', /USDC/],
    ['base', /ETH/],
    ['ethereum', /ETH/],
    ['arbitrum', /ETH/],
    ['solana', /SOL/],
    ['stellar', /XLM/],
  ] as [EarnChain, RegExp][])('%s names the right gas token', (chain, pattern) => {
    expect(gasShortMessage(chain)).toMatch(pattern);
  });

  test('Arc gas has a 20 Gwei mempool floor', () => {
    expect(ARC_MAX_FEE_FLOOR).toBe(20_000_000_000n);
  });
});

describe('live gas estimates', () => {
  test.each(EVM_CHAINS)('%s returns a real estimate', async chain => {
    // Arc's USDC reverts an approve from the zero address, so always name a sender.
    const estimate = await estimateEvmGas(approveOnly(chain), EMPTY_WALLET);
    expect(estimate.gas).toBeGreaterThan(0n);
    expect(estimate.gasPrice).toBeGreaterThan(0n);
    expect(estimate.feeWei).toBe(estimate.gas * estimate.gasPrice);
    if (chain === 'arc') {
      expect(estimate.floorWei).toBe(ARC_MAX_FEE_FLOOR);
      expect(estimate.gasPrice).toBeGreaterThanOrEqual(ARC_MAX_FEE_FLOOR);
    }
  });

  test.each(EVM_CHAINS)('%s reports a gas-short wallet with the right message', async chain => {
    const coverage = await checkGasCoverage(approveOnly(chain), EMPTY_WALLET);
    expect(coverage.covered).toBe(false);
    expect(coverage.message).toBe(gasShortMessage(chain));
    expect(coverage.feeWei).toBeGreaterThan(0n);
  });

  test('Arc native balance is USDC (18-decimal gas token)', async () => {
    const vault = VERIFIED_VAULTS.find(entry => entry.chain === 'arc')!;
    const balance = await nativeBalance('arc', vault.vaultAddress as Address);
    expect(balance).toBeGreaterThan(0n);
    expect(Number(formatWei(balance))).toBeGreaterThan(0);
  });
});
