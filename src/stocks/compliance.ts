import { ChainPaymentError } from '../services/chainErrors';
import { assertStockTradingEnabled } from './controls';
import { assertStockBetaAccess } from './limits';
import { assertStockRegionAllowed } from './ipGeo';
import { restrictedCountries } from './restricted';

export { restrictedCountries };

/**
 * Eligibility for tokenized-stock orders.
 *
 * There is no country-of-residence requirement: most accounts arrive through
 * Google sign-in and have no country on file, so requiring one blocked every
 * real user with `GEO_UNVERIFIED`. The controls that remain are the ones that
 * can actually be enforced without that field:
 *
 *   - the operator kill switch (check-in/check-out open at all);
 *   - the beta allowlist, when one is configured;
 *   - the issuer's restricted-jurisdiction list, applied to the request's edge
 *     IP country rather than to a self-declared profile value;
 *   - the disclosure + "not a US person" attestation, enforced per order by
 *     `requireStockConsent`.
 *
 * A blocked request never reaches the swap: this runs before any balance read,
 * quote or signature.
 */
export function stocksEnabled(): boolean {
  return process.env.STOCKS_ENABLED !== 'false';
}

export function stocksDisabledError(): ChainPaymentError {
  return new ChainPaymentError(
    'STOCKS_DISABLED',
    'Tokenized stocks are not enabled on this deployment.',
    503,
  );
}

export interface StockEligibilityContext {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
}

export async function assertStockEligible(
  user: any,
  request?: StockEligibilityContext,
): Promise<{ country: string }> {
  if (!stocksEnabled()) throw stocksDisabledError();

  await assertStockTradingEnabled();
  assertStockBetaAccess(user);

  const country = request ? assertStockRegionAllowed(request) : '';
  return { country };
}

/** Shown in the UI and stored with every acceptance. */
export const STOCK_ATTESTATION =
  'I confirm I am not a US person and I am not a resident of a restricted jurisdiction.';

export const STOCK_DISCLOSURE = {
  version: '2026-12',
  points: [
    'Tokenized stocks give you economic exposure to the underlying share. They are not shares: you get no voting rights and no direct claim on the issuer.',
    'Your position depends on the issuer and its custodian. If the issuer or custodian fails, the token can lose its backing.',
    'Prices track the underlying equity but can diverge, especially outside US market hours, when the tokens keep trading 24/7.',
    'Dividends and splits are applied through an on-chain multiplier. Your raw token balance stays the same while the displayed balance changes.',
    'The issuer can pause transfers on these tokens. Check-in and check-out are unavailable while a token is paused or while NexusPay has trading paused.',
    'Tokenized stocks are not offered to US persons or to residents of restricted jurisdictions. By continuing you confirm you are neither, and NexusPay blocks connections from restricted countries.',
  ],
} as const;
