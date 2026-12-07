import type { GiftNetwork, GiftTokenSymbol } from '../../models/gift';

export type GiftFamily = 'botchain' | 'evm' | 'ton' | 'solana' | 'stellar';

export type GiftSubmitKind =
  | 'funding_amount'
  | 'funding_gas'
  | 'payout'
  | 'refund_amount'
  | 'refund_gas';

/** Per-gift asset facts resolved once at create time. */
export interface GiftAsset {
  /** Stable (preferred) or native symbol this gift will actually move. */
  tokenSymbol: GiftTokenSymbol;
  /** Decimals of `tokenSymbol` on this chain. */
  tokenDecimals: number;
  /** Symbol the escrow pays network fees in (ETH on EVM, TON, SOL, XLM…). */
  nativeSymbol: string;
  /** Decimals of the native/fee asset (USDC-facade chains may differ). */
  nativeDecimals: number;
  /** Native fee float in base units, resolved from env/default at create. */
  gasFloatUnits: string;
  /** Smallest gift amount in base units the chain's transfer service accepts. */
  minAmountUnits: bigint;
  /** Per-payment cap in base units (service `assertCaps` maximum). */
  maxAmountUnits: bigint;
}

export interface GiftLedgerRecord {
  _id: unknown;
  userOpHash?: string;
}

export type GiftAwaitOutcome = 'confirmed' | 'failed' | 'pending' | 'missing';

export interface GiftAdapter {
  readonly network: GiftNetwork;
  readonly family: GiftFamily;
  /** Throws GiftError(GIFT_NETWORK_UNAVAILABLE) when disabled/unreachable. */
  assertAvailable(): void;
  /** Asset facts for create-time validation and fee float resolution. */
  resolveAsset(tokenSymbol?: string): Promise<GiftAsset>;
  /** The funding sender's chain address, stored as `gift.senderAddress`. */
  resolveSenderAddress(sender: { _id: unknown; privateKey?: string | null }): Promise<string>;  /**
   * Persist the escrow account row (botchain) or derive the chain address
   * (read-only for services that own their own rows). Returns the address to
   * store on `gift.escrow.address` — callers update the gift when it differs.
   */
  createEscrow(gift: {
    _id: unknown;
    escrow: { address: string; privateKey: string };
  }): Promise<string>;
  submitFunding(
    sender: {
      _id: unknown;
      privateKey?: string | null;
      walletAddress?: string | null;
    },
    gift: {
      _id: unknown;
      network: GiftNetwork;
      escrow: { address: string; privateKey: string };
      tokenSymbol: GiftTokenSymbol;
      amount: string;
      gasFloatUnits: string;
    },
    kind: 'funding_amount' | 'funding_gas',
  ): Promise<GiftLedgerRecord>;
  /** Normalize/validate a claim destination; throws GiftError on bad input. */
  validateClaimAddress(address: string): string | Promise<string>;
  /** Wallet-claim destination for the signed-in claimant. */
  resolveClaimantAddress(user: { _id: unknown; privateKey?: string | null; walletAddress?: string | null }): Promise<string>;
  submitPayout(
    gift: {
      _id: unknown;
      network: GiftNetwork;
      escrow: { address: string; privateKey: string };
      tokenSymbol: GiftTokenSymbol;
      amount: string;
      recipientIdentifier: string;
    },
    destination: string,
  ): Promise<GiftLedgerRecord>;
  submitRefund(
    gift: {
      _id: unknown;
      network: GiftNetwork;
      escrow: { address: string; privateKey: string };
      senderAddress: string;
      tokenSymbol: GiftTokenSymbol;
      amount: string;
      gasFloatUnits: string;
    },
    kind: 'refund_amount' | 'refund_gas',
    amount: string,
  ): Promise<GiftLedgerRecord>;
  /** Remaining sweepable escrow balance as a decimal string, or null when none. */
  quoteSweep(gift: {
    _id: unknown;
    network: GiftNetwork;
    escrow: { address: string; privateKey: string };
    gasFloatUnits: string;
  }): Promise<string | null>;
  awaitTransfer(transferId: unknown, timeoutMs: number): Promise<GiftAwaitOutcome>;
  txHashOf(transferId: unknown): Promise<string | undefined>;
  /** True when the error is transient (retry with a fresh idempotency key). */
  isRetryableSubmitError(error: unknown): boolean;
}

export interface GiftNetworkDescriptor {
  network: GiftNetwork;
  family: GiftFamily;
  label: string;
  /** Transferred assets, stable-first. */
  tokens: Array<{ symbol: GiftTokenSymbol; decimals: number; default?: boolean }>;
  enabled: boolean;
}
