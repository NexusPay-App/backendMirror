import { EarnRegistryError, getRegistryEntry } from '../registry';
import { VERIFIED_VAULTS, type VaultRegistryEntry } from '../vaultRegistry';
import { fromUnits, toUnits } from '../evm';
import { User } from '../../models/models';
import { resolveSolanaAccount } from '../../services/solanaWallet';
import type {
  ApyBreakdown,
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
 * Jupiter Lend on Solana.
 *
 * Vault data, APY, positions and unsigned transactions all come from the
 * official Earn API. The registry pins the jlToken mint; if the API returns a
 * different mint, the vault is rejected instead of trusted.
 */

const API_BASE = (process.env.JUPITER_LEND_API_URL || 'https://api.jup.ag/lend/v1/earn').replace(/\/$/, '');

/** 
 * Read lazily so a missing variable fails the Earn call that needs it, naming it,
 * rather than being silently replaced by a shared public endpoint.
 */
function solanaRpc(): string {
  const value = process.env.SOLANA_RPC_URL_MAINNET?.trim();
  if (!value) throw new Error('SOLANA_RPC_URL_MAINNET is not set; Solana Earn is unavailable');
  return value;
}

interface JupiterToken {
  address: string;
  assetAddress: string;
  decimals: number;
  totalAssets: string;
  totalSupply: string;
  supplyRate: string;
  rewardsRate: string;
  totalRate: string;
  liquiditySupplyData?: { withdrawalLimit?: string };
}

interface JupiterPosition {
  token: { address: string; decimals?: number };
  ownerAddress: string;
  shares: string;
  underlyingAssets: string;
}

async function jupiterFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const key = process.env.JUPITER_API_KEY?.trim();
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(key ? { 'x-api-key': key } : {}),
      ...(init?.headers || {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Jupiter Lend returned ${response.status}`);
  }
  return (await response.json()) as T;
}

export class JupiterLendAdapter implements EarnAdapter {
  readonly chain = 'solana' as const;
  readonly protocol = 'jupiter-lend' as const;

  private entries(assets?: readonly EarnAsset[]): VaultRegistryEntry[] {
    return VERIFIED_VAULTS.filter(
      entry =>
        entry.chain === 'solana' &&
        entry.protocol === 'jupiter-lend' &&
        (!assets || assets.includes(entry.asset)),
    );
  }

  private async tokens(): Promise<Map<string, JupiterToken>> {
    const tokens = await jupiterFetch<JupiterToken[]>('/tokens');
    return new Map(tokens.map(token => [token.address, token]));
  }

  private snapshot(entry: VaultRegistryEntry, token: JupiterToken): VaultSnapshot {
    const decimals = token.decimals || 6;
    const tvlUsd = Number(fromUnits(BigInt(token.totalAssets || '0'), decimals));
    const limit = token.liquiditySupplyData?.withdrawalLimit;
    // No published limit means unknown, not "the whole vault is withdrawable".
    const availableLiquidityUsd = limit === undefined ? null : Number(fromUnits(BigInt(limit), decimals));
    // Jupiter reports rates in basis points (347 = 3.47%).
    const base = Number(token.supplyRate || 0) / 100;
    const incentive = Number(token.rewardsRate || 0) / 100;
    const apy: ApyBreakdown = {
      base,
      incentive,
      total: Number(token.totalRate || 0) / 100 || base + incentive,
      variable: true,
    };
    const status: VaultStatus =
      tvlUsd > 0 && availableLiquidityUsd !== null && availableLiquidityUsd / tvlUsd < 0.005
        ? 'low_liquidity'
        : 'active';
    return {
      id: entry.id,
      chain: 'solana',
      protocol: 'jupiter-lend',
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
    const tokens = await this.tokens();
    return this.entries(assets).flatMap(entry => {
      const token = tokens.get(entry.vaultAddress);
      return token ? [this.snapshot(entry, token)] : [];
    });
  }

  async getVault(vaultId: string): Promise<VaultSnapshot> {
    const entry = requireEntry(vaultId);
    const tokens = await this.tokens();
    const token = tokens.get(entry.vaultAddress);
    if (!token) throw new Error('Jupiter no longer lists this vault');
    return this.snapshot(entry, token);
  }

  private async address(userId: string): Promise<string> {
    const user = await User.findById(userId).select('+privateKey');
    if (!user) throw new Error('Account not found');
    const account = await resolveSolanaAccount(user, 'mainnet');
    return account.address;
  }

  private async tokenFor(entry: VaultRegistryEntry) {
    const tokens = await this.tokens();
    const token = tokens.get(entry.vaultAddress);
    if (!token) throw new EarnRegistryError('UNKNOWN_VAULT', 'Jupiter no longer lists this vault');
    return token;
  }

  async prepareDeposit(request: DepositRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId);
    const [token, signer] = await Promise.all([this.tokenFor(entry), this.address(request.userId)]);
    const amount = toUnits(request.amount, token.decimals || 6);
    const { transaction } = await jupiterFetch<{ transaction: string }>('/deposit', {
      method: 'POST',
      body: JSON.stringify({ asset: token.assetAddress, amount: amount.toString(), signer }),
    });
    return {
      vault: this.snapshot(entry, token),
      amountIn: request.amount,
      summary: `Deposit ${request.amount} ${entry.asset} into ${entry.name}`,
      transaction: { chain: 'solana', kind: 'solana', transaction },
    };
  }

  async prepareWithdraw(request: WithdrawRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId);
    const [token, signer] = await Promise.all([this.tokenFor(entry), this.address(request.userId)]);
    const position = await this.getPosition(request.userId, entry.id);
    if (!position) throw new Error('You have no position in this vault');
    const amount =
      request.amount === 'max' || !request.amount
        ? toUnits(position.assets, token.decimals || 6)
        : toUnits(request.amount, token.decimals || 6);
    const { transaction } = await jupiterFetch<{ transaction: string }>('/withdraw', {
      method: 'POST',
      body: JSON.stringify({ asset: token.assetAddress, amount: amount.toString(), signer }),
    });
    return {
      vault: this.snapshot(entry, token),
      amountIn: request.amount === 'max' || !request.amount ? position.assets : request.amount!,
      summary:
        request.amount === 'max' || !request.amount
          ? `Withdraw all ${position.assets} ${entry.asset} from ${entry.name}`
          : `Withdraw ${request.amount} ${entry.asset} from ${entry.name}`,
      transaction: { chain: 'solana', kind: 'solana', transaction },
    };
  }

  async getPosition(userId: string, vaultId: string): Promise<EarnPosition | null> {
    const entry = requireEntry(vaultId);
    const signer = await this.address(userId);
    const positions = await jupiterFetch<JupiterPosition[]>(
      `/positions?users=${encodeURIComponent(signer)}`,
    );
    const position = positions.find(item => item.token?.address === entry.vaultAddress);
    if (!position) return null;
    const vault = await this.getVault(vaultId);
    const decimals = position.token.decimals || 6;
    return {
      userId,
      vaultId,
      chain: 'solana',
      protocol: 'jupiter-lend',
      asset: entry.asset,
      shares: fromUnits(BigInt(position.shares || '0'), decimals),
      assets: fromUnits(BigInt(position.underlyingAssets || '0'), decimals),
      valueUsd: Number(fromUnits(BigInt(position.underlyingAssets || '0'), decimals)),
      accruedYieldUsd: 0,
      apy: vault.apy,
      updatedAt: new Date().toISOString(),
    };
  }

  async getTransactionStatus(signature: string): Promise<EarnTransactionStatus> {
    const { Connection } = await import('@solana/web3.js');
    const connection = new Connection(solanaRpc(), 'confirmed');
    // A single transient RPC failure must not be reported as a permanent failure.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const result = await connection.getSignatureStatuses([signature]);
        const status = result.value[0];
        if (!status) return 'pending';
        if (status.err) return 'failed';
        return status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized'
          ? 'confirmed'
          : 'pending';
      } catch {
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    return 'pending';
  }

  explorerUrl(hash: string): string {
    return `https://solscan.io/tx/${hash}`;
  }
}

function requireEntry(vaultId: string): VaultRegistryEntry {
  const entry = getRegistryEntry(vaultId);
  if (!entry || entry.chain !== 'solana' || entry.protocol !== 'jupiter-lend') {
    throw new EarnRegistryError('UNKNOWN_VAULT', `Vault ${vaultId} is not an allowlisted Jupiter Lend vault`);
  }
  return entry;
}
