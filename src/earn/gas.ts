import { parseGwei, type Address } from 'viem';
import { evmClient, isEvmChain } from './evm';
import type { EarnChain, PreparedTransaction } from './types';

/**
 * Gas estimation and the user-facing "gas short" path.
 *
 * Earn never sponsors gas: the user's smart wallet pays. Arc is the exception in
 * form only — its gas token is USDC, so the message names USDC instead of ETH.
 * Every function here reads a real RPC; none of them guesses a fee.
 */

/** Arc enforces a 20 Gwei maxFeePerGas floor on its mempool. */
export const ARC_MAX_FEE_FLOOR = parseGwei('20');

export function gasShortMessage(chain: EarnChain): string {
  if (chain === 'arc') {
    return 'Add USDC on Arc to your NexusPay wallet to cover the network fee. Arc pays gas in USDC.';
  }
  if (chain === 'ethereum' || chain === 'base' || chain === 'arbitrum') {
    return 'Add ETH on this network to your NexusPay wallet to pay the network fee.';
  }
  if (chain === 'solana') {
    return 'Add a little SOL to your NexusPay wallet to pay the Solana network fee.';
  }
  if (chain === 'stellar') {
    return 'Add a little XLM to your NexusPay wallet to pay the Stellar network fee.';
  }
  return 'Add the network gas token to your NexusPay wallet to pay the fee.';
}

export interface EvmGasEstimate {
  /** Total gas for the calls, summed (a smart-wallet batch pays once per call's gas). */
  gas: bigint;
  gasPrice: bigint;
  feeWei: bigint;
  /** Chain-specific floor applied to the gas price, when one exists. */
  floorWei: bigint | null;
}

function callsOf(prepared: Extract<PreparedTransaction, { kind: 'evm' | 'evm-batch' }>) {
  return prepared.kind === 'evm-batch' ? prepared.calls : [prepared];
}

/**
 * Estimates the gas for an Earn transaction against the live chain.
 *
 * Individual call estimates are summed. That is deliberately conservative for a
 * batched user operation (a batch pays less overhead than separate calls) and
 * it never under-reports the user's required balance.
 */
export async function estimateEvmGas(
  prepared: Extract<PreparedTransaction, { kind: 'evm' | 'evm-batch' }>,
  from?: Address,
): Promise<EvmGasEstimate> {
  if (!isEvmChain(prepared.chain)) throw new Error(`${prepared.chain} is not an EVM chain`);
  const client = evmClient(prepared.chain);
  const calls = callsOf(prepared);

  let gas = 0n;
  for (const call of calls) {
    const estimate = await client.estimateGas({
      account: from,
      to: call.to as Address,
      data: call.data as `0x${string}`,
      value: BigInt(call.value || '0'),
    });
    gas += estimate;
  }

  let gasPrice = await client.getGasPrice();
  let floorWei: bigint | null = null;
  if (prepared.chain === 'arc') {
    floorWei = ARC_MAX_FEE_FLOOR;
    if (gasPrice < ARC_MAX_FEE_FLOOR) gasPrice = ARC_MAX_FEE_FLOOR;
  }

  return { gas, gasPrice, feeWei: gas * gasPrice, floorWei };
}

/** Native gas-token balance. On Arc the native token is USDC (18 decimals). */
export async function nativeBalance(chain: EarnChain, address: Address): Promise<bigint> {
  return evmClient(chain).getBalance({ address });
}

export interface GasCoverage {
  covered: boolean;
  balanceWei: bigint;
  feeWei: bigint;
  message?: string;
}

/** Compares a real balance with a real estimate. Never throws for a shortfall. */
export async function checkGasCoverage(
  prepared: Extract<PreparedTransaction, { kind: 'evm' | 'evm-batch' }>,
  address: Address,
): Promise<GasCoverage> {
  const [balance, estimate] = await Promise.all([
    nativeBalance(prepared.chain, address),
    estimateEvmGas(prepared, address),
  ]);
  if (balance >= estimate.feeWei) {
    return { covered: true, balanceWei: balance, feeWei: estimate.feeWei };
  }
  return {
    covered: false,
    balanceWei: balance,
    feeWei: estimate.feeWei,
    message: gasShortMessage(prepared.chain),
  };
}

/** Formats wei as a short human string for preflight tables (18 decimals). */
export function formatWei(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const fraction = (wei % 10n ** 18n).toString().padStart(18, '0').slice(0, 6);
  return `${whole}.${fraction}`;
}
