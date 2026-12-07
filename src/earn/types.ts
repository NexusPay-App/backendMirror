/**
 * Protocol-agnostic Earn contract.
 *
 * Every chain/protocol integration implements `EarnAdapter`. The app only ever
 * talks to this interface, so adding a protocol later is a new adapter file plus
 * registry entries — no route, service or UI change.
 */

/** Chains that ship (or will ship) an Earn adapter. `arc` is EVM-compatible. */
export type EarnChain = 'solana' | 'stellar' | 'base' | 'ethereum' | 'arbitrum' | 'arc';

/** Protocols behind the Earn product. One adapter per protocol. */
export type EarnProtocol = 'jupiter-lend' | 'aave-v3' | 'morpho' | 'blend-v2' | 'arc-erc4626';

/** Assets Earn accepts. EURC is Arc-only. */
export type EarnAsset = 'USDC' | 'USDT' | 'EURC';

/**
 * Vault availability as reported by the protocol at read time.
 * - `low_liquidity`: deposits are blocked and withdrawals may be partial.
 * - `paused`: deposits and withdrawals are blocked.
 */
export type VaultStatus = 'active' | 'paused' | 'low_liquidity';

/**
 * Yield always has two components so they can be shown separately.
 * `variable` is a literal `true` on purpose: the API cannot express a fixed rate.
 */
export interface ApyBreakdown {
  /** Underlying lending-market yield, annualized, in percent (e.g. 5.12). */
  base: number;
  /** Additional token incentives, annualized, in percent. */
  incentive: number;
  /** `base + incentive`, annualized, in percent. */
  total: number;
  variable: true;
}

/** A vault/pool as the app should display it. */
export interface VaultSnapshot {
  /** Registry id, e.g. `aave-v3-base-usdc`. Stable across deployments. */
  id: string;
  chain: EarnChain;
  protocol: EarnProtocol;
  protocolName: string;
  name: string;
  asset: EarnAsset;
  /** Pool/vault contract address, exactly as verified in the registry. */
  vaultAddress: string;
  status: VaultStatus;
  /**
   * Yield read from the protocol, or `null` when it publishes no rate we can
   * read. The UI renders `null` as "—"; nothing is estimated or defaulted.
   */
  apy: ApyBreakdown | null;
  tvlUsd: number;
  /**
   * Assets immediately withdrawable by users, in USD, or `null` when the
   * protocol does not publish a scalar liquidity figure. Never substitute TVL:
   * the UI renders an unknown value as "—" instead of inventing a number.
   */
  availableLiquidityUsd: number | null;
  curator?: string;
  sourceUrl: string;
  updatedAt: string;
}

/** A user's position in one vault. */
export interface EarnPosition {
  userId: string;
  vaultId: string;
  chain: EarnChain;
  protocol: EarnProtocol;
  asset: EarnAsset;
  /** Vault share balance as a decimal string. */
  shares: string;
  /** Underlying asset amount as a decimal string. */
  assets: string;
  valueUsd: number;
  accruedYieldUsd: number;
  /** `null` when the vault publishes no readable rate (see `VaultSnapshot.apy`). */
  apy: ApyBreakdown | null;
  updatedAt: string;
}

export interface DepositRequest {
  userId: string;
  vaultId: string;
  /** Asset amount as a decimal string (not base units). */
  amount: string;
  /** Caller-supplied key so a retried request cannot double-deposit. */
  idempotencyKey: string;
}

export interface WithdrawRequest {
  userId: string;
  vaultId: string;
  /** Decimal string, or `max` for the full position. */
  amount?: string | 'max';
  idempotencyKey: string;
}

/**
 * A chain-native transaction the client signs. Kept as a discriminated union so
 * the app never needs protocol-specific branches.
 */
export type PreparedTransaction =
  | { chain: EarnChain; kind: 'evm'; to: string; data: string; value: string }
  | {
      chain: EarnChain;
      kind: 'evm-batch';
      calls: { to: string; data: string; value: string }[];
    }
  | { chain: 'solana'; kind: 'solana'; transaction: string; lastValidBlockHeight?: number }
  | { chain: 'stellar'; kind: 'stellar'; xdr: string };

/** Everything the confirmation screen needs before the user signs. */
export interface EarnQuote {
  vault: VaultSnapshot;
  /** Assets moved in this step, as a decimal string. */
  amountIn: string;
  /** Short human-readable summary for the confirmation flow. */
  summary: string;
  transaction: PreparedTransaction;
  /** Populated once a transaction hash/signature exists. */
  explorerUrl?: string;
}

export type EarnTransactionStatus = 'pending' | 'confirmed' | 'failed';

/**
 * The only surface the rest of the app uses. Implementations must:
 * - only serve vaults present in the verified registry,
 * - never invent an APY (read it from the protocol),
 * - report `paused`/`low_liquidity` instead of attempting a doomed deposit.
 */
export interface EarnAdapter {
  readonly chain: EarnChain;
  readonly protocol: EarnProtocol;

  /** Vaults this adapter can serve, optionally filtered by asset. */
  listVaults(assets?: readonly EarnAsset[]): Promise<VaultSnapshot[]>;

  /** One vault, including live status/APY. Throws if not in the registry. */
  getVault(vaultId: string): Promise<VaultSnapshot>;

  /** Build an unsigned deposit transaction plus its quote. */
  prepareDeposit(request: DepositRequest): Promise<EarnQuote>;

  /** Build an unsigned withdraw transaction plus its quote. */
  prepareWithdraw(request: WithdrawRequest): Promise<EarnQuote>;

  /** Position for one user in one vault, or `null` when there is none. */
  getPosition(userId: string, vaultId: string): Promise<EarnPosition | null>;

  /** Chain-level confirmation state for a submitted transaction. */
  getTransactionStatus(signature: string): Promise<EarnTransactionStatus>;

  /** Public explorer URL for a chain transaction. */
  explorerUrl(signature: string): string;
}
