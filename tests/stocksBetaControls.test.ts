import { betaAccessAllowed, dailyNotionalUsedUsd } from '../src/stocks/limits';
import { stockSolSponsorshipEnabled } from '../src/stocks/solFunding';
import { requestCountry } from '../src/stocks/ipGeo';
import {
  maxQuoteDeviationBps,
  confirmGraceBlocks,
  confirmTimeoutMs,
} from '../src/stocks/stockOrders';

describe('beta allowlist', () => {
  const original = process.env.STOCKS_BETA_ALLOWLIST;
  afterEach(() => {
    if (original === undefined) delete process.env.STOCKS_BETA_ALLOWLIST;
    else process.env.STOCKS_BETA_ALLOWLIST = original;
  });

  test('allows everyone when the allowlist is empty', () => {
    delete process.env.STOCKS_BETA_ALLOWLIST;
    expect(betaAccessAllowed({ _id: 'u1', email: 'a@b.com' })).toBe(true);
  });

  test('restricts to listed users or emails', () => {
    process.env.STOCKS_BETA_ALLOWLIST = 'u2, c@d.com';
    expect(betaAccessAllowed({ _id: 'u2', email: 'x@y.com' })).toBe(true);
    expect(betaAccessAllowed({ _id: 'u1', email: 'c@d.com' })).toBe(true);
    expect(betaAccessAllowed({ _id: 'u1', email: 'x@y.com' })).toBe(false);
  });
});

describe('SOL sponsorship flag', () => {
  const original = process.env.STOCKS_SOL_SPONSORSHIP_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.STOCKS_SOL_SPONSORSHIP_ENABLED;
    else process.env.STOCKS_SOL_SPONSORSHIP_ENABLED = original;
  });

  test('disabled by default', () => {
    delete process.env.STOCKS_SOL_SPONSORSHIP_ENABLED;
    expect(stockSolSponsorshipEnabled()).toBe(false);
  });

  test('enabled only on literal true', () => {
    process.env.STOCKS_SOL_SPONSORSHIP_ENABLED = 'true';
    expect(stockSolSponsorshipEnabled()).toBe(true);
    process.env.STOCKS_SOL_SPONSORSHIP_ENABLED = '1';
    expect(stockSolSponsorshipEnabled()).toBe(false);
  });
});

describe('IP country resolution', () => {
  test('reads the configured header', () => {
    process.env.STOCKS_IP_COUNTRY_HEADER = 'x-country';
    expect(requestCountry({ headers: { 'x-country': 'de' } })).toBe('DE');
    delete process.env.STOCKS_IP_COUNTRY_HEADER;
  });

  test('falls back to common proxy headers', () => {
    delete process.env.STOCKS_IP_COUNTRY_HEADER;
    expect(requestCountry({ headers: { 'cf-ipcountry': 'fr' } })).toBe('FR');
    expect(requestCountry({ headers: { 'x-vercel-ip-country': 'jp' } })).toBe('JP');
  });

  test('returns empty when no header is present', () => {
    delete process.env.STOCKS_IP_COUNTRY_HEADER;
    expect(requestCountry({ headers: {} })).toBe('');
    expect(requestCountry({})).toBe('');
  });
});

describe('quote sanity helpers', () => {
  const originalDev = process.env.STOCK_MAX_QUOTE_DEVIATION_BPS;
  const originalGrace = process.env.STOCK_CONFIRM_GRACE_BLOCKS;
  const originalTimeout = process.env.STOCK_CONFIRM_TIMEOUT_MS;
  afterEach(() => {
    if (originalDev === undefined) delete process.env.STOCK_MAX_QUOTE_DEVIATION_BPS;
    else process.env.STOCK_MAX_QUOTE_DEVIATION_BPS = originalDev;
    if (originalGrace === undefined) delete process.env.STOCK_CONFIRM_GRACE_BLOCKS;
    else process.env.STOCK_CONFIRM_GRACE_BLOCKS = originalGrace;
    if (originalTimeout === undefined) delete process.env.STOCK_CONFIRM_TIMEOUT_MS;
    else process.env.STOCK_CONFIRM_TIMEOUT_MS = originalTimeout;
  });

  test('maxQuoteDeviationBps defaults to 200', () => {
    delete process.env.STOCK_MAX_QUOTE_DEVIATION_BPS;
    expect(maxQuoteDeviationBps()).toBe(200);
  });

  test('confirmGraceBlocks defaults to 30', () => {
    delete process.env.STOCK_CONFIRM_GRACE_BLOCKS;
    expect(confirmGraceBlocks()).toBe(30);
  });

  test('confirmTimeoutMs defaults to 120000', () => {
    delete process.env.STOCK_CONFIRM_TIMEOUT_MS;
    expect(confirmTimeoutMs()).toBe(120_000);
  });
});
