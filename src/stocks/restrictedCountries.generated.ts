/**
 * GENERATED FILE - do not edit by hand.
 *
 * Source: https://assets.backed.fi/legal-documentation/restricted-countries
 * Fetched: 2026-12-01
 * Refresh: npm run stocks:restricted-countries (runs automatically before a build)
 *
 * The issuer publishes this list as prose. `npm run stocks:restricted-countries:check`
 * fails when the published names change, so a new restricted jurisdiction is
 * reviewed instead of being taken from memory.
 */
export const RESTRICTED_COUNTRIES_SOURCE = 'https://assets.backed.fi/legal-documentation/restricted-countries';
export const RESTRICTED_COUNTRIES_FETCHED_AT = '2026-12-01';

/** Sanctions plus the US securities restriction. */
export const PROHIBITED_COUNTRY_CODES = [
  'IR',
  'KP',
  'SY',
  'US',
] as const;

/** Jurisdictions the issuer states it does not service. */
export const NON_SERVICEABLE_COUNTRY_CODES = [
  'AF',
  'BY',
  'CF',
  'CD',
  'CU',
  'ET',
  'HT',
  'IQ',
  'LB',
  'LY',
  'ML',
  'MZ',
  'MM',
  'NI',
  'NG',
  'PH',
  'RU',
  'SO',
  'SS',
  'SD',
  'VE',
  'YE',
  'ZW',
] as const;

/** Blocking either list blocks the country. */
export const RESTRICTED_COUNTRY_CODES: readonly string[] = [
  'IR',
  'KP',
  'SY',
  'US',
  'AF',
  'BY',
  'CF',
  'CD',
  'CU',
  'ET',
  'HT',
  'IQ',
  'LB',
  'LY',
  'ML',
  'MZ',
  'MM',
  'NI',
  'NG',
  'PH',
  'RU',
  'SO',
  'SS',
  'SD',
  'VE',
  'YE',
  'ZW',
];

/** Stated restrictions that an ISO-2 country code cannot express. */
export const UNMAPPED_RESTRICTIONS = [
  'Occupied regions of Ukraine',
] as const;
