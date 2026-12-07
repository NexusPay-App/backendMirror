import { erc20Abi, parseAbi, type Address } from 'viem';
import { getRegistryEntry, EarnRegistryError } from '../registry';
import { VERIFIED_VAULTS, type VaultRegistryEntry } from '../vaultRegistry';
import {
  evmClient,
  evmExplorerTx,
  fromUnits,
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
 * Curated Morpho vaults (ERC-4626).
 *
 * APY comes from Morpho's official API; share price, TVL and balances are read
 * on-chain. A vault the API cannot price is reported `paused` rather than shown
 * with a made-up rate.
 */

const vaultAbi = parseAbi([
  'function decimals() view returns (uint8)',
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function maxWithdraw(address owner) view returns (uint256)',
  'function deposit(uint256 assets, address receiver) returns (uint256)',
  'function withdraw(uint256 assets, address receiver, address owner) returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
]);

const MORPHO_API = 'https://blue-api.morpho.org/graphql';
const CHAIN_IDS: Partial<Record<EarnChain, number>> = { ethereum: 1, base: 8453 };

interface MorphoState {
  netApy: number | null;
  totalAssets: number | null;
}

export class MorphoAdapter implements EarnAdapter {
  constructor(readonly chain: EarnChain) {}

  readonly protocol = 'morpho' as const;

  private entries(assets?: readonly EarnAsset[]): VaultRegistryEntry[] {
    return VERIFIED_VAULTS.filter(
      entry =>
        entry.chain === this.chain &&
        entry.protocol === 'morpho' &&
        (!assets || assets.includes(entry.asset)),
    );
  }

  private async apiState(entry: VaultRegistryEntry): Promise<MorphoState> {
    const chainId = CHAIN_IDS[entry.chain];
    if (!chainId) return { netApy: null, totalAssets: null };
    try {
      const response = await fetch(MORPHO_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query:
            'query($address: String!, $chainId: Int!) { vaultByAddress(address: $address, chainId: $chainId) { state { netApy totalAssets } } }',
          variables: { address: entry.vaultAddress, chainId },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return { netApy: null, totalAssets: null };
      const body = (await response.json()) as {
        data?: { vaultByAddress?: { state?: { netApy?: number | null; totalAssets?: number | null } } };
      };
      const state = body.data?.vaultByAddress?.state;
      return {
        netApy: typeof state?.netApy === 'number' ? state.netApy * 100 : null,
        totalAssets: typeof state?.totalAssets === 'number' ? state.totalAssets : null,
      };
    } catch {
      return { netApy: null, totalAssets: null };
    }
  }

  private async snapshot(entry: VaultRegistryEntry): Promise<VaultSnapshot> {
    const client = evmClient(entry.chain);
    const [totalAssets, api] = await Promise.all([
      client.readContract({
        address: entry.vaultAddress as Address,
        abi: vaultAbi,
        functionName: 'totalAssets',
      }),
      this.apiState(entry),
    ]);
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    const tvlUsd = Number(fromUnits(totalAssets, decimals));
    // A missing API rate is not a zero rate: the vault is reported unavailable
    // rather than shown with an invented APY.
    const base = api.netApy ?? 0;
    const apy: ApyBreakdown = { base, incentive: 0, total: base, variable: true };
    const status: VaultStatus = api.netApy === null ? 'paused' : 'active';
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
      // The API reports raw base units; the on-chain read is already scaled.
      tvlUsd,
      // Morpho does not publish a scalar liquidity figure for a vault (liquidity
      // lives per market). Report `null` so the UI shows "—" instead of
      // pretending the whole TVL is withdrawable.
      availableLiquidityUsd: null,
      curator: entry.curator,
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
    if (!entry || entry.chain !== this.chain || entry.protocol !== 'morpho') {
      throw new EarnRegistryError('UNKNOWN_VAULT', `Vault ${vaultId} is not a Morpho vault on ${this.chain}`);
    }
    return this.snapshot(entry);
  }

  async prepareDeposit(request: DepositRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId, this.chain);
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    const units = toUnits(request.amount, decimals);
    const owner = await userEvmAddress(request.userId);
    const { encodeFunctionData } = await import('viem');
    return {
      vault: await this.getVault(entry.id),
      amountIn: request.amount,
      summary: `Deposit ${request.amount} ${entry.asset} into ${entry.name}`,
      transaction: {
        chain: entry.chain,
        kind: 'evm-batch',
        calls: [
          {
            to: entry.vaultAddress,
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
    const entry = requireEntry(request.vaultId, this.chain);
    const owner = await userEvmAddress(request.userId);
    const position = await this.getPosition(request.userId, entry.id);
    if (!position) throw new Error('You have no position in this vault');
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    const { encodeFunctionData } = await import('viem');
    const max = request.amount === 'max' || !request.amount;
    const shares = toUnits(position.shares, decimals);

    return {
      vault: await this.getVault(entry.id),
      amountIn: max ? position.assets : request.amount!,
      summary: max
        ? `Withdraw all ${position.assets} ${entry.asset} from ${entry.name}`
        : `Withdraw ${request.amount} ${entry.asset} from ${entry.name}`,
      transaction: {
        chain: entry.chain,
        kind: 'evm',
        to: entry.vaultAddress,
        data: encodeFunctionData({
          abi: vaultAbi,
          functionName: max ? 'redeem' : 'withdraw',
          args: max
            ? [shares, owner, owner]
            : [toUnits(request.amount!, decimals), owner, owner],
        }),
        value: '0',
      },
    };
  }

  async getPosition(userId: string, vaultId: string): Promise<EarnPosition | null> {
    const entry = requireEntry(vaultId, this.chain);
    const owner = await userEvmAddress(userId);
    const client = evmClient(entry.chain);
    const sharesUnits = await client.readContract({
      address: entry.vaultAddress as Address,
      abi: vaultAbi,
      functionName: 'balanceOf',
      args: [owner],
    });
    if (sharesUnits === 0n) return null;
    const [assetsUnits, vault] = await Promise.all([
      client.readContract({
        address: entry.vaultAddress as Address,
        abi: vaultAbi,
        functionName: 'convertToAssets',
        args: [sharesUnits],
      }),
      this.getVault(vaultId),
    ]);
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    return {
      userId,
      vaultId,
      chain: entry.chain,
      protocol: 'morpho',
      asset: entry.asset,
      shares: fromUnits(sharesUnits, decimals),
      assets: fromUnits(assetsUnits, decimals),
      valueUsd: Number(fromUnits(assetsUnits, decimals)),
      accruedYieldUsd: 0,
      apy: vault.apy,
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

function requireEntry(vaultId: string, chain: EarnChain): VaultRegistryEntry {
  const entry = getRegistryEntry(vaultId);
  if (!entry || entry.chain !== chain || entry.protocol !== 'morpho') {
    throw new EarnRegistryError('UNKNOWN_VAULT', `Vault ${vaultId} is not an allowlisted Morpho vault on ${chain}`);
  }
  return entry;
}
