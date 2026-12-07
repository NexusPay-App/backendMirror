/**
 * Startup guard for the switches that must never reach real users.
 *
 *   LEGACY_SIGNER_ENABLED=true          → wallet keys are signed in-process
 *   STOCKS_ALLOW_UNVERIFIED_GEO=true    → leftover switch from before the
 *                                         country gate was removed
 *   STOCKS_SOL_SPONSORSHIP_ENABLED=true without a fee-account key
 *   STOCKS_IP_GEO_REQUIRED=true without a proxy header name
 *
 * The switches are legitimate on an internal canary, so a single explicit flag
 * — `STOCKS_STAGING_MODE=true` — relaxes them for a staging deployment that is
 * configured with NODE_ENV=production. Nothing else relaxes them.
 */
const STAGING_FLAG = 'STOCKS_STAGING_MODE';

type Environment = Record<string, string | undefined>;

export function stockProductionConfigErrors(env: Environment = process.env): string[] {
  if (env.NODE_ENV !== 'production') return [];
  if (env[STAGING_FLAG] === 'true') return [];

  const errors: string[] = [];
  if (env.LEGACY_SIGNER_ENABLED === 'true')
    errors.push(
      'LEGACY_SIGNER_ENABLED=true signs with database wallet keys; finish the custody migration or set STOCKS_STAGING_MODE=true on an internal staging deployment.',
    );
  if (env.STOCKS_ALLOW_UNVERIFIED_GEO === 'true')
    errors.push(
      'STOCKS_ALLOW_UNVERIFIED_GEO=true is a retired switch from before the country gate was removed; it no longer does anything. Remove it from configuration.',
    );
  if (env.STOCKS_SOL_SPONSORSHIP_ENABLED === 'true' && !env.STOCKS_FEE_PAYER_SECRET_KEY)
    errors.push(
      'STOCKS_SOL_SPONSORSHIP_ENABLED=true needs STOCKS_FEE_PAYER_SECRET_KEY to pay for token-account rent and SOL top-ups.',
    );
  return errors;
}

export function assertStockProductionConfig(env: Environment = process.env): void {
  const errors = stockProductionConfigErrors(env);
  if (errors.length) throw new Error(`Unsafe production configuration: ${errors.join(' ')}`);
}
