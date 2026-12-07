import { encodeFunctionData, erc20Abi, parseAbi, zeroAddress, type Address } from 'viem';
import { EarnRegistryError, getRegistryEntry } from '../registry';
import { VERIFIED_VAULTS, type VaultRegistryEntry } from '../vaultRegistry';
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
  DepositRequest,
  EarnAdapter,
  EarnAsset,
  EarnPosition,
  EarnQuote,
  EarnTransactionStatus,
  VaultSnapshot,
  VaultStatus,
  WithdrawRequest,
} from '../types';

/**
 * Arc Earn vaults, read and executed entirely on chain.
 *
 * Both registry vaults were verified as ERC-4626 whose `asset()` is the expected
 * Arc stablecoin. Circle's Earn Kit SDK used to supply the listing (APY, status,
 * liquidity); it was dropped because every installed copy of it depends on a zod
 * 3 tree with an unfixed high advisory, and everything Earn actually needs is
 * readable from the vault contract.
 *
 * What the chain can answer, and what we report:
 * - `totalAssets()`/`decimals()` -> TVL and share maths.
 * - `maxDeposit(receiver)` -> whether a deposit for that receiver can succeed
 *   today. Zero (or a revert) is reported as `paused`, never assumed open.
 * - APY is not published on chain, so it is `null`; the UI renders "—".
 * - There is no scalar withdrawable-liquidity figure, so it is `null` too.
 *
 * If the on-chain `asset()` no longer matches the registry entry, the vault
 * fails closed instead of serving a stale number.
 */

const vaultAbi = parseAbi([
  'function asset() view returns (address)',
  'function decimals() view returns (uint8)',
  'function totalAssets() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function maxDeposit(address receiver) view returns (uint256)',
  'function deposit(uint256 assets, address receiver) returns (uint256)',
  'function withdraw(uint256 assets, address receiver, address owner) returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
]);

interface OnChainVault {
  asset: Address;
  decimals: number;
  totalAssets: bigint;
}

interface VaultRead {
  onChain: OnChainVault;
  depositsOpen: boolean;
}

export class ArcErc4626Adapter implements EarnAdapter {
  readonly chain = 'arc' as const;
  readonly protocol = 'arc-erc4626' as const;

  private entries(assets?: readonly EarnAsset[]): VaultRegistryEntry[] {
    return VERIFIED_VAULTS.filter(
      entry =>
        entry.chain === 'arc' &&
        entry.protocol === 'arc-erc4626' &&
        (!assets || assets.includes(entry.asset)),
    );
  }

  /** Whether `receiver` can deposit today. A failed read is a closed vault. */
  private async depositsOpen(address: Address, receiver: Address): Promise<boolean> {
    try {
      const capacity = await evmClient('arc').readContract({
        address,
        abi: vaultAbi,
        functionName: 'maxDeposit',
        args: [receiver],
      });
      return capacity > 0n;
    } catch {
      return false;
    }
  }

  private async read(entry: VaultRegistryEntry, receiver?: Address): Promise<VaultRead> {
    const client = evmClient('arc');
    const address = entry.vaultAddress as Address;
    const [asset, decimals, totalAssets] = await Promise.all([
      client.readContract({ address, abi: vaultAbi, functionName: 'asset' }),
      client.readContract({ address, abi: vaultAbi, functionName: 'decimals' }),
      client.readContract({ address, abi: vaultAbi, functionName: 'totalAssets' }),
    ]);
    const expected = stablecoinAddress('arc', entry.asset);
    if (String(asset).toLowerCase() !== expected.toLowerCase()) {
      throw new Error(
        `Arc vault ${entry.id} no longer holds ${entry.asset}: on-chain asset() is ${asset}`,
      );
    }
    return {
      onChain: { asset: asset as Address, decimals: Number(decimals), totalAssets },
      depositsOpen: await this.depositsOpen(address, receiver ?? zeroAddress),
    };
  }

  private snapshot(entry: VaultRegistryEntry, read: VaultRead): VaultSnapshot {
    const assetDecimals = stablecoinDecimals('arc', entry.asset);
    const status: VaultStatus = read.depositsOpen ? 'active' : 'paused';
    return {
      id: entry.id,
      chain: 'arc',
      protocol: 'arc-erc4626',
      protocolName: entry.protocolName,
      name: entry.name,
      asset: entry.asset,
      vaultAddress: entry.vaultAddress,
      status,
      // ERC-4626 exposes no rate: a share price is a level, not a yield.
      apy: null,
      tvlUsd: Number(fromUnits(read.onChain.totalAssets, assetDecimals)),
      // The vault publishes no scalar "withdrawable now" figure.
      availableLiquidityUsd: null,
      curator: entry.curator,
      sourceUrl: entry.verification.sourceUrl,
      updatedAt: new Date().toISOString(),
    };
  }

  private async snapshotFor(entry: VaultRegistryEntry, receiver?: Address): Promise<VaultSnapshot> {
    return this.snapshot(entry, await this.read(entry, receiver));
  }

  async listVaults(assets?: readonly EarnAsset[]): Promise<VaultSnapshot[]> {
    const entries = this.entries(assets);
    if (entries.length === 0) return [];
    const results = await Promise.allSettled(
      entries.map(async entry => this.snapshotFor(entry)),
    );
    return results
      .filter((result): result is PromiseFulfilledResult<VaultSnapshot> => result.status === 'fulfilled')
      .map(result => result.value);
  }

  async getVault(vaultId: string): Promise<VaultSnapshot> {
    return this.snapshotFor(requireEntry(vaultId));
  }

  async prepareDeposit(request: DepositRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId);
    const decimals = stablecoinDecimals('arc', entry.asset);
    const units = toUnits(request.amount, decimals);
    const owner = await userEvmAddress(request.userId);
    const read = await this.read(entry, owner);
    if (!read.depositsOpen) {
      throw new Error(`Earn vault ${entry.name} is not accepting deposits right now`);
    }
    const asset = stablecoinAddress('arc', entry.asset);
    return {
      vault: this.snapshot(entry, read),
      amountIn: request.amount,
      summary: `Deposit ${request.amount} ${entry.asset} into ${entry.name}`,
      transaction: {
        chain: 'arc',
        kind: 'evm-batch',
        calls: [
          {
            to: asset,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'approve',
              args: [entry.vaultAddress as Address, units],
            }),
            value: '0',
          },
          {
            to: entry.vaultAddress,
            data: encodeFunctionData({
              abi: vaultAbi,
              functionName: 'deposit',
              args: [units, owner],
            }),
            value: '0',
          },
        ],
      },
    };
  }

  async prepareWithdraw(request: WithdrawRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId);
    const owner = await userEvmAddress(request.userId);
    const [position, read] = await Promise.all([
      this.getPosition(request.userId, entry.id),
      this.read(entry, owner),
    ]);
    if (!position) throw new Error('You have no position in this vault');
    const max = request.amount === 'max' || !request.amount;
    const assetDecimals = stablecoinDecimals('arc', entry.asset);

    return {
      vault: this.snapshot(entry, read),
      amountIn: max ? position.assets : request.amount!,
      summary: max
        ? `Withdraw all ${position.assets} ${entry.asset} from ${entry.name}`
        : `Withdraw ${request.amount} ${entry.asset} from ${entry.name}`,
      transaction: {
        chain: 'arc',
        kind: 'evm',
        to: entry.vaultAddress,
        data: encodeFunctionData({
          abi: vaultAbi,
          functionName: max ? 'redeem' : 'withdraw',
          args: max
            ? [toUnits(position.shares, read.onChain.decimals), owner, owner]
            : [toUnits(request.amount!, assetDecimals), owner, owner],
        }),
        value: '0',
      },
    };
  }

  async getPosition(userId: string, vaultId: string): Promise<EarnPosition | null> {
    const entry = requireEntry(vaultId);
    const owner = await userEvmAddress(userId);
    const read = await this.read(entry, owner);
    const sharesUnits = await evmClient('arc').readContract({
      address: entry.vaultAddress as Address,
      abi: vaultAbi,
      functionName: 'balanceOf',
      args: [owner],
    });
    if (sharesUnits === 0n) return null;
    const assetsUnits = await evmClient('arc').readContract({
      address: entry.vaultAddress as Address,
      abi: vaultAbi,
      functionName: 'convertToAssets',
      args: [sharesUnits],
    });
    const assetDecimals = stablecoinDecimals('arc', entry.asset);
    return {
      userId,
      vaultId,
      chain: 'arc',
      protocol: 'arc-erc4626',
      asset: entry.asset,
      shares: fromUnits(sharesUnits, read.onChain.decimals),
      assets: fromUnits(assetsUnits, assetDecimals),
      valueUsd: Number(fromUnits(assetsUnits, assetDecimals)),
      accruedYieldUsd: 0,
      apy: null,
      updatedAt: new Date().toISOString(),
    };
  }

  async getTransactionStatus(signature: string): Promise<EarnTransactionStatus> {
    try {
      const receipt = await evmClient('arc').getTransactionReceipt({
        hash: signature as `0x${string}`,
      });
      return receipt.status === 'success' ? 'confirmed' : 'failed';
    } catch {
      return 'pending';
    }
  }

  explorerUrl(hash: string): string {
    return evmExplorerTx('arc', hash);
  }
}

function requireEntry(vaultId: string): VaultRegistryEntry {
  const entry = getRegistryEntry(vaultId);
  if (!entry || entry.chain !== 'arc' || entry.protocol !== 'arc-erc4626') {
    throw new EarnRegistryError('UNKNOWN_VAULT', `Vault ${vaultId} is not an allowlisted Arc vault`);
  }
  return entry;
}
