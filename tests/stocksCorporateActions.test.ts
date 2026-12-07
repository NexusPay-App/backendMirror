import { corporateActionAlertHours } from '../src/stocks/corporateActions';

const original = process.env.STOCK_CORPORATE_ACTION_ALERT_HOURS;

describe('corporate action alert window', () => {
  afterEach(() => {
    if (original === undefined) delete process.env.STOCK_CORPORATE_ACTION_ALERT_HOURS;
    else process.env.STOCK_CORPORATE_ACTION_ALERT_HOURS = original;
  });

  test('defaults to 72 hours', () => {
    delete process.env.STOCK_CORPORATE_ACTION_ALERT_HOURS;
    expect(corporateActionAlertHours()).toBe(72);
  });

  test('honors a configured window', () => {
    process.env.STOCK_CORPORATE_ACTION_ALERT_HOURS = '24';
    expect(corporateActionAlertHours()).toBe(24);
  });

  test('rejects invalid values with fallback', () => {
    process.env.STOCK_CORPORATE_ACTION_ALERT_HOURS = '-5';
    expect(corporateActionAlertHours()).toBe(72);
    process.env.STOCK_CORPORATE_ACTION_ALERT_HOURS = 'abc';
    expect(corporateActionAlertHours()).toBe(72);
  });
});