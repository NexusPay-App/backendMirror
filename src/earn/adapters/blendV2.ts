import { rpc, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { EarnRegistryError, getRegistryEntry } from '../registry';
import { VERIFIED_VAULTS, type VaultRegistryEntry } from '../vaultRegistry';
import { fromUnits, toUnits } from '../evm';
import { User } from '../../models/models';
import { resolveStellarAccount } from '../../services/stellarWallet';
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
 * Blend V2 on Stellar, supply-only.
 *
 * The pool contract is pinned in the registry. Supply/withdraw requests go
 * through the pool's `submit` entry point; a withdrawal can only ever target
 * the caller's own position.
 */

const STELLAR_PASSPHRASE = 'Public Global Stellar Network ; September 2015';

/** Read at call time so a missing variable names itself instead of defaulting. */
function sorobanRpc(): string {
  const value =
    process.env.STELLAR_SOROBAN_RPC_URL_MAINNET?.trim() ||
    process.env.STELLAR_SOROBAN_RPC_URL?.trim();
  if (!value) throw new Error('STELLAR_SOROBAN_RPC_URL_MAINNET is not set; Stellar Earn is unavailable');
  return value;
}

/** Stellar USDC Stellar Asset Contract, pinned by the environment contract. */
function usdcSac(): string {
  const value = process.env.STELLAR_USDC_SAC?.trim();
  if (!value) throw new Error('STELLAR_USDC_SAC is not set; Stellar Earn is unavailable');
  return value;
}

function network() {
  return { rpc: sorobanRpc(), passphrase: STELLAR_PASSPHRASE };
}

interface BlendPool {
  reserves: Map<string, any>;
}

async function blendSdk() {
  const sdk = await import('@blend-capital/blend-sdk');
  return sdk as any;
}

export class BlendV2Adapter implements EarnAdapter {
  readonly chain = 'stellar' as const;
  readonly protocol = 'blend-v2' as const;

  private entries(assets?: readonly EarnAsset[]): VaultRegistryEntry[] {
    return VERIFIED_VAULTS.filter(
      entry =>
        entry.chain === 'stellar' &&
        entry.protocol === 'blend-v2' &&
        (!assets || assets.includes(entry.asset)),
    );
  }

  private async pool(poolId: string): Promise<BlendPool> {
    const { PoolV2 } = await blendSdk();
    return (await PoolV2.load(network(), poolId)) as BlendPool;
  }

  private reserveFor(pool: BlendPool, asset: EarnAsset) {
    const sac = asset === 'USDC' ? usdcSac() : '';
    for (const reserve of pool.reserves.values()) {
      if (reserve.assetId === sac) return reserve;
    }
    throw new Error(`Blend pool does not list ${asset}`);
  }

  private snapshot(entry: VaultRegistryEntry, pool: BlendPool): VaultSnapshot {
    const reserve = this.reserveFor(pool, entry.asset);
    const base = Number(reserve.estSupplyApy || 0) * 100;
    const tvl = Number(reserve.totalSupplyFloat());
    // Blend exposes borrowed and supplied totals; the difference is what the
    // pool can pay out now. Both values are read from the pool ledger.
    const available = Math.max(0, tvl - Number(reserve.totalLiabilitiesFloat()));
    const apy: ApyBreakdown = { base, incentive: 0, total: base, variable: true };
    const status: VaultStatus = tvl <= 0 ? 'paused' : available / tvl < 0.005 ? 'low_liquidity' : 'active';
    return {
      id: entry.id,
      chain: 'stellar',
      protocol: 'blend-v2',
      protocolName: entry.protocolName,
      name: entry.name,
      asset: entry.asset,
      vaultAddress: entry.vaultAddress,
      status,
      apy,
      tvlUsd: tvl,
      availableLiquidityUsd: available,
      sourceUrl: entry.verification.sourceUrl,
      updatedAt: new Date().toISOString(),
    };
  }

  async listVaults(assets?: readonly EarnAsset[]): Promise<VaultSnapshot[]> {
    const results = await Promise.allSettled(
      this.entries(assets).map(async entry => this.snapshot(entry, await this.pool(entry.vaultAddress))),
    );
    return results
      .filter((result): result is PromiseFulfilledResult<VaultSnapshot> => result.status === 'fulfilled')
      .map(result => result.value);
  }

  async getVault(vaultId: string): Promise<VaultSnapshot> {
    const entry = requireEntry(vaultId);
    return this.snapshot(entry, await this.pool(entry.vaultAddress));
  }

  private async address(userId: string): Promise<string> {
    const user = await User.findById(userId).select('+privateKey');
    if (!user) throw new Error('Account not found');
    const account = await resolveStellarAccount(user, 'mainnet');
    return account.address;
  }

  private async prepareSubmit(input: {
    poolId: string;
    address: string;
    amount: bigint;
    requestType: number;
  }): Promise<string> {
    const { PoolContract } = await blendSdk();
    const operationXdr = new PoolContract(input.poolId).submit({
      from: input.address,
      spender: input.address,
      to: input.address,
      requests: [
        {
          request_type: input.requestType,
          address: usdcSac(),
          amount: input.amount,
        },
      ],
    });
    if (typeof operationXdr !== 'string') throw new Error('Blend did not return a transaction operation');
    const operation = xdr.Operation.fromXDR(operationXdr, 'base64');
    const server = new rpc.Server(sorobanRpc());
    const account = await server.getAccount(input.address);
    const transaction = new TransactionBuilder(account, {
      fee: '1000000',
      networkPassphrase: STELLAR_PASSPHRASE,
    })
      .addOperation(operation)
      .setTimeout(60)
      .build();
    const prepared = await server.prepareTransaction(transaction);
    return prepared.toXDR();
  }

  async prepareDeposit(request: DepositRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId);
    const address = await this.address(request.userId);
    const units = toUnits(request.amount, 7);
    const { RequestType } = await blendSdk();
    const xdrString = await this.prepareSubmit({
      poolId: entry.vaultAddress,
      address,
      amount: units,
      requestType: RequestType.Supply,
    });
    return {
      vault: await this.getVault(entry.id),
      amountIn: request.amount,
      summary: `Supply ${request.amount} ${entry.asset} to ${entry.name}`,
      transaction: { chain: 'stellar', kind: 'stellar', xdr: xdrString },
    };
  }

  async prepareWithdraw(request: WithdrawRequest): Promise<EarnQuote> {
    const entry = requireEntry(request.vaultId);
    const address = await this.address(request.userId);
    const position = await this.getPosition(request.userId, entry.id);
    if (!position) throw new Error('You have no position in this pool');
    const max = request.amount === 'max' || !request.amount;
    const units = max ? toUnits(position.assets, 7) : toUnits(request.amount!, 7);
    const { RequestType } = await blendSdk();
    const xdrString = await this.prepareSubmit({
      poolId: entry.vaultAddress,
      address,
      amount: units,
      requestType: RequestType.Withdraw,
    });
    return {
      vault: await this.getVault(entry.id),
      amountIn: max ? position.assets : request.amount!,
      summary: max
        ? `Withdraw all ${position.assets} ${entry.asset} from ${entry.name}`
        : `Withdraw ${request.amount} ${entry.asset} from ${entry.name}`,
      transaction: { chain: 'stellar', kind: 'stellar', xdr: xdrString },
    };
  }

  async getPosition(userId: string, vaultId: string): Promise<EarnPosition | null> {
    const entry = requireEntry(vaultId);
    const address = await this.address(userId);
    const [{ PoolUser }, pool] = await Promise.all([blendSdk(), this.pool(entry.vaultAddress)]);
    const user = await PoolUser.load(network(), entry.vaultAddress, pool, address);
    const index = [...pool.reserves.entries()].find(([, reserve]) =>
      entry.asset === 'USDC' ? reserve.assetId === usdcSac() : false,
    )?.[0];
    if (!index) return null;
    const reserve = pool.reserves.get(index);
    const bTokens = (user.positions.supply.get(Number(index)) || 0n) as bigint;
    if (bTokens === 0n) return null;
    const assetsUnits = reserve.toAssetFromBToken(bTokens) as bigint;
    const vault = await this.getVault(vaultId);
    return {
      userId,
      vaultId,
      chain: 'stellar',
      protocol: 'blend-v2',
      asset: entry.asset,
      // bTokens are shown as the position's share balance.
      shares: fromUnits(bTokens, 7),
      assets: fromUnits(assetsUnits, 7),
      valueUsd: Number(fromUnits(assetsUnits, 7)),
      accruedYieldUsd: 0,
      apy: vault.apy,
      updatedAt: new Date().toISOString(),
    };
  }

  async getTransactionStatus(signature: string): Promise<EarnTransactionStatus> {
    try {
      const server = new rpc.Server(sorobanRpc());
      const result = await server.getTransaction(signature);
      if (result.status === 'SUCCESS') return 'confirmed';
      if (result.status === 'FAILED') return 'failed';
      return 'pending';
    } catch {
      return 'pending';
    }
  }

  explorerUrl(hash: string): string {
    return `https://stellar.expert/explorer/public/tx/${hash}`;
  }
}

function requireEntry(vaultId: string): VaultRegistryEntry {
  const entry = getRegistryEntry(vaultId);
  if (!entry || entry.chain !== 'stellar' || entry.protocol !== 'blend-v2') {
    throw new EarnRegistryError('UNKNOWN_VAULT', `Vault ${vaultId} is not an allowlisted Blend pool`);
  }
  return entry;
}
