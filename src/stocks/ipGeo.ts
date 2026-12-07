import { ChainPaymentError } from '../services/chainErrors';
import { restrictedCountries } from './restricted';

/**
 * Country of request origin, read from the CDN/proxy that terminates the
 * connection rather than from anything the client can type.
 *
 * Cloudflare sends `cf-ipcountry`, Vercel sends `x-vercel-ip-country`. Both are
 * set by the edge and cannot be spoofed by the browser, so they are the only
 * trustworthy source here. When no proxy header is present (local development,
 * a bare Node process) the country is unknown — see `assertStockRegionAllowed`.
 */
const PROXY_COUNTRY_HEADERS = ['cf-ipcountry', 'x-vercel-ip-country'];

/** Codes that mean "the edge could not place this address". */
const UNKNOWN_CODES = new Set(['', 'XX', 'T1', 'A1', 'A2', 'O1', 'EU', 'AP']);

export function requestCountry(req: {
  headers?: Record<string, string | string[] | undefined>;
}): string {
  const configured = process.env.STOCKS_IP_COUNTRY_HEADER?.trim().toLowerCase();
  const names = configured ? [configured] : PROXY_COUNTRY_HEADERS;
  for (const name of names) {
    const raw = req?.headers?.[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    const code = String(value ?? '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code) && !UNKNOWN_CODES.has(code)) return code;
  }
  return '';
}

/**
 * Block an order whose connection resolves to a restricted jurisdiction.
 *
 * There is no country-of-residence requirement any more; this is the substitute
 * control. It fails *closed* only when a deployment opts in with
 * `STOCKS_IP_GEO_REQUIRED=true`, which is correct for a deployment that is
 * always behind a geo-aware proxy: a missing header there means the proxy was
 * bypassed. Everywhere else a missing header is simply unknown and the
 * disclosure attestation carries the compliance weight.
 */
export function assertStockRegionAllowed(req: {
  headers?: Record<string, string | string[] | undefined>;
}): string {
  const country = requestCountry(req);
  if (!country) {
    if (process.env.STOCKS_IP_GEO_REQUIRED === 'true')
      throw new ChainPaymentError(
        'GEO_UNVERIFIED',
        'We could not confirm the country this connection is coming from. Turn off any VPN or proxy and try again.',
        403,
      );
    return '';
  }
  if (restrictedCountries().includes(country))
    throw new ChainPaymentError(
      'GEO_RESTRICTED',
      'Tokenized stocks are not available in your jurisdiction.',
      403,
    );
  return country;
}

export function __resetIpGeoForTests(): void {
  // Kept for symmetry with the other modules; ipGeo has no mutable state.
}
