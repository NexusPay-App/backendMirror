import { ChainPaymentError } from '../services/chainErrors';
import type { StablecoinSymbol, StockSide, StockSymbol } from './solanaAssets.config';

/**
 * xChange RFQ adapter — V1.5, deliberately not implemented.
 *
 * V1 trades through Jupiter because it needs no issuer onboarding. xChange
 * quotes firm prices from the issuer, which is worth having later but requires
 * an account, so this file only fixes the shape of the three steps so the order
 * service does not have to be restructured when V1.5 lands:
 *
 *   quote    → what the issuer will pay / charge, with a firm expiry
 *   authorize→ terms the user approved, bound to that quote
 *   settle   → on-chain outcome, reconciled like a Jupiter swap
 *
 * Do not add sweeping-wallet or issuer Market Flow addresses here: V1 must never
 * move user funds to an issuer-controlled address. An xChange fill still settles
 * to the user's own token account.
 */
export interface XchangeQuoteRequest {
  symbol: StockSymbol;
  side: StockSide;
  stablecoin: StablecoinSymbol;
  /** Stablecoin amount for check-in, displayed share quantity for check-out. */
  amount: string;
  /** Raw on-chain units for the input asset, computed before the request. */
  inputUnits: string;
  /** Wallet the settled tokens must land in. */
  address: string;
}

export interface XchangeQuote {
  id: string;
  symbol: StockSymbol;
  side: StockSide;
  stablecoin: StablecoinSymbol;
  inputUnits: string;
  outputUnits: string;
  /** Display units, already multiplied — never compare these with raw balances. */
  outputAmount: string;
  minimumOutputUnits: string;
  priceUsd: number;
  expiresAt: string;
}

export interface XchangeAuthorization {
  quoteId: string;
  userId: string;
  /** Digest of the approved terms, so a replay cannot change the amount. */
  termsDigest: string;
  authorizedAt: string;
}

export type XchangeSettlementStatus = 'pending' | 'settled' | 'failed';

export interface XchangeSettlement {
  quoteId: string;
  status: XchangeSettlementStatus;
  /** Solana signature, present once the issuer broadcasts. */
  transactionHash?: string;
  receivedUnits?: string;
  failureCode?: string;
}

export interface XchangeAdapter {
  readonly id: 'xchange-rfq';
  quote(request: XchangeQuoteRequest): Promise<XchangeQuote>;
  authorize(quote: XchangeQuote, authorization: XchangeAuthorization): Promise<XchangeAuthorization>;
  settle(authorization: XchangeAuthorization): Promise<XchangeSettlement>;
}

/** Off unless a deployment has live xChange credentials and has opted in. */
export function xchangeEnabled(): boolean {
  return process.env.STOCKS_XCHANGE_ENABLED === 'true';
}

/**
 * Replaced by the real RFQ client in V1.5. Until then an enabled flag is a
 * misconfiguration, not a fallback: refuse loudly rather than route elsewhere.
 */
export function getXchangeAdapter(): XchangeAdapter {
  throw new ChainPaymentError(
    'XCHANGE_NOT_IMPLEMENTED',
    'xChange RFQ is not available on this deployment. Tokenized-stock orders use the Jupiter route.',
    503,
  );
}
