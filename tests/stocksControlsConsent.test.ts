import { environmentTradingEnabled } from '../src/stocks/controls';
import { recordStockConsent } from '../src/stocks/consent';
import { STOCK_ATTESTATION, STOCK_DISCLOSURE } from '../src/stocks/compliance';

describe('kill switch environment default', () => {
  const original = process.env.STOCKS_TRADING_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.STOCKS_TRADING_ENABLED;
    else process.env.STOCKS_TRADING_ENABLED = original;
  });

  test('enabled unless explicitly false', () => {
    delete process.env.STOCKS_TRADING_ENABLED;
    expect(environmentTradingEnabled()).toBe(true);
    process.env.STOCKS_TRADING_ENABLED = 'false';
    expect(environmentTradingEnabled()).toBe(false);
    process.env.STOCKS_TRADING_ENABLED = '0';
    expect(environmentTradingEnabled()).toBe(true);
  });
});

describe('consent attestation validation', () => {
  test('requires a positive attestation', async () => {
    await expect(
      recordStockConsent('u1', { disclosureVersion: STOCK_DISCLOSURE.version, notRestrictedPerson: false }),
    ).rejects.toMatchObject({ code: 'ATTESTATION_REQUIRED' });
  });

  test('requires a positive attestation when omitted', async () => {
    await expect(
      recordStockConsent('u1', { disclosureVersion: STOCK_DISCLOSURE.version }),
    ).rejects.toMatchObject({ code: 'ATTESTATION_REQUIRED' });
  });

  test('rejects an outdated disclosure version', async () => {
    await expect(
      recordStockConsent('u1', { disclosureVersion: '2025-01', notRestrictedPerson: true }),
    ).rejects.toMatchObject({ code: 'DISCLOSURE_OUTDATED' });
  });

  test('STOCK_ATTESTATION is a non-empty string', () => {
    expect(typeof STOCK_ATTESTATION).toBe('string');
    expect(STOCK_ATTESTATION.length).toBeGreaterThan(10);
  });
});
