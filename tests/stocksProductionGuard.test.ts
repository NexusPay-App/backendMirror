import { stockProductionConfigErrors, assertStockProductionConfig } from '../src/stocks/productionGuard';

const production = { NODE_ENV: 'production' };

test('production refuses the legacy signer and the unverified-geo override', () => {
  const errors = stockProductionConfigErrors({
    ...production,
    LEGACY_SIGNER_ENABLED: 'true',
    STOCKS_ALLOW_UNVERIFIED_GEO: 'true',
  });
  expect(errors).toHaveLength(2);
  expect(errors[0]).toMatch(/LEGACY_SIGNER_ENABLED/);
  expect(errors[1]).toMatch(/STOCKS_ALLOW_UNVERIFIED_GEO/);
});

test('one unsafe flag is enough to refuse startup', () => {
  expect(() =>
    assertStockProductionConfig({ ...production, LEGACY_SIGNER_ENABLED: 'true' }),
  ).toThrow(/LEGACY_SIGNER_ENABLED/);
  expect(() =>
    assertStockProductionConfig({ ...production, STOCKS_ALLOW_UNVERIFIED_GEO: 'true' }),
  ).toThrow(/STOCKS_ALLOW_UNVERIFIED_GEO/);
});

test('a staging deployment relaxes the guard only when it opts in explicitly', () => {
  expect(
    stockProductionConfigErrors({
      ...production,
      STOCKS_STAGING_MODE: 'true',
      LEGACY_SIGNER_ENABLED: 'true',
      STOCKS_ALLOW_UNVERIFIED_GEO: 'true',
    }),
  ).toEqual([]);
  // Anything other than the literal true is not an opt-in.
  expect(
    stockProductionConfigErrors({
      ...production,
      STOCKS_STAGING_MODE: '1',
      LEGACY_SIGNER_ENABLED: 'true',
    }),
  ).toHaveLength(1);
});

test('non-production environments are never blocked', () => {
  expect(
    stockProductionConfigErrors({ NODE_ENV: 'development', LEGACY_SIGNER_ENABLED: 'true' }),
  ).toEqual([]);
  expect(
    stockProductionConfigErrors({ NODE_ENV: 'test', STOCKS_ALLOW_UNVERIFIED_GEO: 'true' }),
  ).toEqual([]);
});

test('a safe production configuration passes', () => {
  expect(() => assertStockProductionConfig({ ...production, LEGACY_SIGNER_ENABLED: 'false' })).not.toThrow();
});
