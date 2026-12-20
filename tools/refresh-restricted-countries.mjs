#!/usr/bin/env node
/**
 * Refreshes src/stocks/restrictedCountries.generated.ts from the issuer's
 * published restricted-country list:
 *   https://assets.backed.fi/legal-documentation/restricted-countries
 *
 * The page renders two columns (Prohibited / Non-Serviceable) as a single
 * paragraph of <br/>-separated names. Those names are mapped to ISO-2 codes so
 * the compliance check can compare them with a stored country. Any name the map
 * does not know fails the refresh instead of being silently dropped — a new
 * sanctioned jurisdiction must break this tool, not leak through.
 *
 * Usage:
 *   node tools/refresh-restricted-countries.mjs             # fetch and write
 *   node tools/refresh-restricted-countries.mjs --if-stale  # skip when < 7 days old
 *   node tools/refresh-restricted-countries.mjs --check     # fail on drift/unreachable
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SOURCE = 'https://assets.backed.fi/legal-documentation/restricted-countries';
const OUTPUT = path.resolve(
  import.meta.dirname,
  '../src/stocks/restrictedCountries.generated.ts',
);
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

/** Exact names as printed by the issuer, plus the aliases they have used. */
const ISO2 = {
  Afghanistan: 'AF',
  Belarus: 'BY',
  Burma: 'MM',
  'Central African Republic': 'CF',
  'Congo (Democratic Republic of the)': 'CD',
  'Congo, Democratic Republic of the': 'CD',
  'Democratic Republic of the Congo': 'CD',
  Cuba: 'CU',
  'Democratic People\u2019s Republic of Korea': 'KP',
  'Democratic People\u2019s Republic of Korea (North Korea)': 'KP',
  Ethiopia: 'ET',
  Haiti: 'HT',
  'Iran (Islamic Republic of)': 'IR',
  Iran: 'IR',
  Iraq: 'IQ',
  Lebanon: 'LB',
  Libya: 'LY',
  Mali: 'ML',
  Mozambique: 'MZ',
  Myanmar: 'MM',
  Nicaragua: 'NI',
  Nigeria: 'NG',
  'North Korea': 'KP',
  Philippines: 'PH',
  'Russian Federation': 'RU',
  Russia: 'RU',
  Somalia: 'SO',
  'South Sudan': 'SS',
  Sudan: 'SD',
  'Syrian Arab Republic': 'SY',
  Syria: 'SY',
  'United States': 'US',
  'United States of America': 'US',
  USA: 'US',
  'Venezuela (Bolivarian Republic of)': 'VE',
  Venezuela: 'VE',
  Yemen: 'YE',
  Zimbabwe: 'ZW',
};

/**
 * Restrictions the issuer states that cannot be expressed as an ISO-2 code.
 * They stay visible in the generated file so the gap is documented rather than
 * forgotten; enforcing them needs a region signal NexusPay does not collect.
 */
const NON_ISO_RESTRICTIONS = new Set(['Occupied regions of Ukraine']);

const COLUMN =
  /<strong>([^<]+)<\/strong><\/p><\/div>\s*<div class="legal-documentation-table-value">\s*<p[^>]*>([\s\S]*?)<\/p>/g;

function lines(fragment) {
  return fragment
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

/** Drops the explanatory sentences that share the column with the names. */
function isProse(line) {
  return line.length > 40 || /[.:_;]/.test(line) || /\s{2,}/.test(line);
}

function parse(html) {
  const columns = {};
  for (const [, label, body] of html.matchAll(COLUMN)) {
    const key = label.trim().toLowerCase();
    const names = lines(body).filter(line => !isProse(line));
    if (key.includes('prohibited')) columns.prohibited = names;
    else if (key.includes('non-serviceable')) columns.nonServiceable = names;
  }
  if (!columns.prohibited?.length || !columns.nonServiceable?.length)
    throw new Error('Could not find both restricted-country columns on the issuer page');
  return columns;
}

function toCodes(names, column) {
  const codes = [];
  const unmapped = [];
  for (const name of names) {
    const code = ISO2[name];
    if (code) codes.push(code);
    else if (!NON_ISO_RESTRICTIONS.has(name)) unmapped.push(name);
  }
  if (unmapped.length)
    throw new Error(
      `${column} lists countries with no ISO-2 mapping: ${unmapped.join(', ')}. ` +
        'Add them to ISO2 in tools/refresh-restricted-countries.mjs and re-run.',
    );
  return [...new Set(codes)];
}

function render(parsed, fetchedAt) {
  const prohibited = toCodes(parsed.prohibited, 'Prohibited');
  const nonServiceable = toCodes(parsed.nonServiceable, 'Non-Serviceable');
  if (!prohibited.includes('US'))
    throw new Error('The issuer page no longer prohibits the United States; refusing to guess');
  if (nonServiceable.length < 20)
    throw new Error(
      `Only ${nonServiceable.length} non-serviceable countries parsed; the page layout probably changed`,
    );
  const restricted = [...new Set([...prohibited, ...nonServiceable])];
  const unmapped = parsed.prohibited
    .concat(parsed.nonServiceable)
    .filter(name => NON_ISO_RESTRICTIONS.has(name));

  const list = (values, indent = '  ') =>
    values.map(value => `${indent}'${value}',`).join('\n');

  return `/**
 * GENERATED FILE - do not edit by hand.
 *
 * Source: ${SOURCE}
 * Fetched: ${fetchedAt}
 * Refresh: npm run stocks:restricted-countries (runs automatically before a build)
 *
 * The issuer publishes this list as prose. \`npm run stocks:restricted-countries:check\`
 * fails when the published names change, so a new restricted jurisdiction is
 * reviewed instead of being taken from memory.
 */
export const RESTRICTED_COUNTRIES_SOURCE = '${SOURCE}';
export const RESTRICTED_COUNTRIES_FETCHED_AT = '${fetchedAt}';

/** Sanctions plus the US securities restriction. */
export const PROHIBITED_COUNTRY_CODES = [
${list(prohibited)}
] as const;

/** Jurisdictions the issuer states it does not service. */
export const NON_SERVICEABLE_COUNTRY_CODES = [
${list(nonServiceable)}
] as const;

/** Blocking either list blocks the country. */
export const RESTRICTED_COUNTRY_CODES: readonly string[] = [
${list(restricted)}
];

/** Stated restrictions that an ISO-2 country code cannot express. */
export const UNMAPPED_RESTRICTIONS = [
${list(unmapped)}
] as const;
`;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const existing = await readFile(OUTPUT, 'utf8').catch(() => '');
  const previousDate = existing.match(/RESTRICTED_COUNTRIES_FETCHED_AT = '([^']+)'/)?.[1];

  if (args.has('--if-stale') && previousDate) {
    const age = Date.now() - Date.parse(`${previousDate}T00:00:00Z`);
    if (Number.isFinite(age) && age < STALE_MS) {
      console.log(`Restricted-country list is current (${previousDate}); skipping refresh.`);
      return;
    }
  }

  let html;
  try {
    const response = await fetch(SOURCE, {
      headers: { Accept: 'text/html', 'User-Agent': 'NexusPay compliance refresh' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    html = await response.text();
  } catch (error) {
    const message = `Could not read ${SOURCE}: ${error instanceof Error ? error.message : error}`;
    // A build must not depend on the issuer's CDN; keep the committed list.
    if (args.has('--check') || !existing) throw new Error(message);
    console.warn(`${message}\nKeeping the committed list from ${previousDate ?? 'an earlier refresh'}.`);
    return;
  }

  const fetchedAt = new Date().toISOString().slice(0, 10);
  let content;
  try {
    content = render(parse(html), fetchedAt);
  } catch (error) {
    const message = `Could not parse restricted-country list from ${SOURCE}: ${error instanceof Error ? error.message : error}`;
    if (args.has('--check') || !existing) throw new Error(message);
    console.warn(`${message}\nKeeping the committed list from ${previousDate ?? 'an earlier refresh'}.`);
    return;
  }
  const withoutDate = text => text.replace(/^( \* Fetched: |export const RESTRICTED_COUNTRIES_FETCHED_AT = ')[^'\n]*'?.*$/gm, '');

  if (args.has('--check')) {
    if (!existing) throw new Error(`${path.relative(process.cwd(), OUTPUT)} is missing`);
    if (withoutDate(existing) !== withoutDate(content))
      throw new Error(
        'The issuer restricted-country list changed. Run `npm run stocks:restricted-countries` and review the diff.',
      );
    console.log('Restricted-country list matches the issuer.');
    return;
  }

  if (existing && withoutDate(existing) === withoutDate(content)) {
    console.log('Restricted-country list is unchanged.');
    return;
  }
  await writeFile(OUTPUT, content, 'utf8');
  console.log(`Wrote ${path.relative(process.cwd(), OUTPUT)} (${fetchedAt}).`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
