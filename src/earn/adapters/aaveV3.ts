import { encodeFunctionData, erc20Abi, parseAbi, type Address } from 'viem';
import { VERIFIED_VAULTS, type VaultRegistryEntry } from '../vaultRegistry';
import { EarnRegistryError, getRegistryEntry } from '../registry';
import {
  evmClient,
  evmExplorerTx,
  fromUnits,
  stablecoinAddress,
  stablecoinDecimals,
  toUnits,
  userEvmAddress,
} from '../evm';
import type {
  ApyBreakdown,
  DepositRequest,
  EarnAdapter,
  EarnAsset,
  EarnChain,
  EarnPosition,
  EarnQuote,
  EarnTransactionStatus,
  VaultSnapshot,
  VaultStatus,
  WithdrawRequest,
} from '../types';

/**
 * Aave V3 on Ethereum, Base and Arbitrum.
 *
 * The registry address is the Pool contract; the asset selects the reserve.
 * APY is read on-chain from `currentLiquidityRate` (ray), so it always matches
 * the protocol rather than a cached number.
 */

const poolAbi = parseAbi([
  'function getReserveData(address asset) view returns ((uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))',
  'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
  'function withdraw(address asset, uint256 amount, address to) returns (uint256)',
  'function getPaused(address asset) view returns (bool)',
]);

const MAX_UINT256 = (1n << 256n) - 1n;
const RAY = 1e27;

interface ReserveState {
  aToken: Address;
  liquidityRate: bigint;
  paused: boolean;
}

export class AaveV3Adapter implements EarnAdapter {
  constructor(readonly chain: EarnChain) {}

  readonly protocol = 'aave-v3' as const;

  private entries(assets?: readonly EarnAsset[]): VaultRegistryEntry[] {
    return VERIFIED_VAULTS.filter(
      entry =>
        entry.chain === this.chain &&
        entry.protocol === 'aave-v3' &&
        (!assets || assets.includes(entry.asset)),
    );
  }

  private async reserve(entry: VaultRegistryEntry): Promise<ReserveState> {
    const client = evmClient(entry.chain);
    const asset = stablecoinAddress(entry.chain, entry.asset);
    const data = (await client.readContract({
      address: entry.vaultAddress as Address,
      abi: poolAbi,
      functionName: 'getReserveData',
      args: [asset],
    })) as unknown as { currentLiquidityRate: bigint; aTokenAddress: Address };

    let paused = false;
    try {
      paused = await client.readContract({
        address: entry.vaultAddress as Address,
        abi: poolAbi,
        functionName: 'getPaused',
        args: [asset],
      });
    } catch {
      // Older Aave deployments do not expose getPaused; treat as not paused.
      paused = false;
    }
    return { aToken: data.aTokenAddress, liquidityRate: data.currentLiquidityRate, paused };
  }

  private async snapshot(entry: VaultRegistryEntry): Promise<VaultSnapshot> {
    const client = evmClient(entry.chain);
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    const asset = stablecoinAddress(entry.chain, entry.asset);
    const reserve = await this.reserve(entry);
    const [tvlUnits, liquidityUnits] = await Promise.all([
      client.readContract({
        address: reserve.aToken,
        abi: erc20Abi,
        functionName: 'totalSupply',
      }),
      client.readContract({
        address: asset,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [reserve.aToken],
      }),
    ]);

    const tvlUsd = Number(fromUnits(tvlUnits, decimals));
    const availableLiquidityUsd = Number(fromUnits(liquidityUnits, decimals));
    const base = (Number(reserve.liquidityRate) / RAY) * 100;
    const apy: ApyBreakdown = {
      base,
      incentive: 0,
      total: base,
      variable: true,
    };
    const status: VaultStatus = reserve.paused
      ? 'paused'
      : tvlUsd > 0 && availableLiquidityUsd / tvlUsd < 0.005
        ? 'low_liquidity'
        : 'active';

    return {
      id: entry.id,
      chain: entry.chain,
      protocol: entry.protocol,
      protocolName: entry.protocolName,
      name: entry.name,
      asset: entry.asset,
      vaultAddress: entry.vaultAddress,
      status,
      apy,
      tvlUsd,
      availableLiquidityUsd,
      sourceUrl: entry.verification.sourceUrl,
      updatedAt: new Date().toISOString(),
    };
  }

  async listVaults(assets?: readonly EarnAsset[]): Promise<VaultSnapshot[]> {
    const results = await Promise.allSettled(
      this.entries(assets).map(entry => this.snapshot(entry)),
    );
    return results
      .filter((result): result is PromiseFulfilledResult<VaultSnapshot> => result.status === 'fulfilled')
      .map(result => result.value);
  }

  async getVault(vaultId: string): Promise<VaultSnapshot> {
    const entry = getRegistryEntry(vaultId);
    if (!entry || entry.chain !== this.chain || entry.protocol !== 'aave-v3') {
      throw new EarnRegistryError('UNKNOWN_VAULT', `Vault ${vaultId} is not an Aave vault on ${this.chain}`);
    }
    return this.snapshot(entry);
  }

  async prepareDeposit(request: DepositRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId, this.chain, 'aave-v3');
    const asset = stablecoinAddress(entry.chain, entry.asset);
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    const units = toUnits(request.amount, decimals);
    const owner = await userEvmAddress(request.userId);
    const pool = entry.vaultAddress;

    return {
      vault: await this.getVault(entry.id),
      amountIn: request.amount,
      summary: `Deposit ${request.amount} ${entry.asset} into ${entry.name}`,
      transaction: {
        chain: entry.chain,
        kind: 'evm-batch',
        calls: [
          {
            to: asset,
            data: encodeApprove(pool, units),
            value: '0',
          },
          {
            to: pool,
            data: encodeSupply(asset, units, owner),
            value: '0',
          },
        ],
      },
    };
  }

  async prepareWithdraw(request: WithdrawRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId, this.chain, 'aave-v3');
    const asset = stablecoinAddress(entry.chain, entry.asset);
    const owner = await userEvmAddress(request.userId);
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    const position = await this.getPosition(request.userId, entry.id);
    if (!position) throw new Error('You have no position in this vault');
    const units =
      !request.amount || request.amount === 'max'
        ? MAX_UINT256
        : toUnits(request.amount, decimals);

    return {
      vault: await this.getVault(entry.id),
      amountIn: request.amount === 'max' || !request.amount ? position.assets : request.amount,
      summary:
        request.amount === 'max' || !request.amount
          ? `Withdraw all ${position.assets} ${entry.asset} from ${entry.name}`
          : `Withdraw ${request.amount} ${entry.asset} from ${entry.name}`,
      transaction: {
        chain: entry.chain,
        kind: 'evm',
        to: entry.vaultAddress,
        data: encodeWithdraw(asset, units, owner),
        value: '0',
      },
    };
  }

  async getPosition(userId: string, vaultId: string): Promise<EarnPosition | null> {
    const entry = requireEntry(vaultId, this.chain, 'aave-v3');
    const owner = await userEvmAddress(userId);
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    const reserve = await this.reserve(entry);
    const shares = await evmClient(entry.chain).readContract({
      address: reserve.aToken,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    });
    if (shares === 0n) return null;
    const assets = fromUnits(shares, decimals);
    const snapshot = await this.getVault(vaultId);
    return {
      userId,
      vaultId,
      chain: entry.chain,
      protocol: entry.protocol,
      asset: entry.asset,
      shares: assets,
      assets,
      valueUsd: Number(assets),
      accruedYieldUsd: 0,
      apy: snapshot.apy,
      updatedAt: new Date().toISOString(),
    };
  }

  async getTransactionStatus(signature: string): Promise<EarnTransactionStatus> {
    try {
      const receipt = await evmClient(this.chain).getTransactionReceipt({
        hash: signature as `0x${string}`,
      });
      return receipt.status === 'success' ? 'confirmed' : 'failed';
    } catch {
      return 'pending';
    }
  }

  explorerUrl(hash: string): string {
    return evmExplorerTx(this.chain, hash);
  }
}

function requireEntry(vaultId: string, chain: EarnChain, protocol: 'aave-v3'): VaultRegistryEntry {
  const entry = getRegistryEntry(vaultId);
  if (!entry || entry.chain !== chain || entry.protocol !== protocol) {
    throw new EarnRegistryError('UNKNOWN_VAULT', `Vault ${vaultId} is not an allowlisted ${protocol} vault on ${chain}`);
  }
  return entry;
}

function encodeApprove(spender: string, amount: bigint): string {
  return encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [spender as Address, amount],
  });
}

function encodeSupply(asset: Address, amount: bigint, owner: Address): string {
  return encodeFunctionData({
    abi: poolAbi,
    functionName: 'supply',
    args: [asset, amount, owner, 0],
  });
}

function encodeWithdraw(asset: Address, amount: bigint, owner: Address): string {
  return encodeFunctionData({
    abi: poolAbi,
    functionName: 'withdraw',
    args: [asset, amount, owner],
  });
}
