import { RESTRICTED_COUNTRY_CODES } from './restrictedCountries.generated';

/**
 * The jurisdiction blocklist.
 *
 * The list comes from the issuer's published page,
 * https://assets.backed.fi/legal-documentation/restricted-countries, via
 * `npm run stocks:restricted-countries`, which regenerates
 * restrictedCountries.generated.ts before every build. Do not hand-maintain it:
 * `npm run stocks:restricted-countries:check` fails when the issuer's page and
 * the generated list disagree, at which point a human reviews the diff.
 *
 * `STOCKS_RESTRICTED_COUNTRIES` can only tighten the list, never widen it: an
 * operator may add a jurisdiction but not remove one the issuer blocks.
 */
export function restrictedCountries(): string[] {
  const configured = process.env.STOCKS_RESTRICTED_COUNTRIES;
  const extra = (configured === undefined || configured.trim() === ''
    ? []
    : configured.split(',')
  )
    .map(value => value.trim().toUpperCase())
    .filter(Boolean);
  return Array.from(new Set([...RESTRICTED_COUNTRY_CODES, ...extra]));
}
