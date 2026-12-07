import { stockSolShortfallError, stockSolSponsorshipEnabled, stockSolTopUpLimits } from '../src/stocks/solFunding';
import { ensureStockSolFunding } from '../src/stocks/solFunding';

const envKeys = [
  'STOCKS_SOL_SPONSORSHIP_ENABLED',
  'STOCKS_SOL_TOPUP_LAMPORTS',
  'STOCKS_SOL_TOPUP_DAILY_LAMPORTS',
  'STOCKS_SOL_TOPUP_GLOBAL_DAILY_LAMPORTS',
  'STOCKS_FEE_PAYER_SECRET_KEY',
] as const;

function clearEnv() {
  for (const key of envKeys) delete process.env[key];
}

describe('SOL sponsorship', () => {
  afterEach(clearEnv);

  test('disabled by default', () => {
    clearEnv();
    expect(stockSolSponsorshipEnabled()).toBe(false);
  });

  test('enabled only on literal true', () => {
    process.env.STOCKS_SOL_SPONSORSHIP_ENABLED = 'true';
    expect(stockSolSponsorshipEnabled()).toBe(true);
    process.env.STOCKS_SOL_SPONSORSHIP_ENABLED = 'TRUE';
    expect(stockSolSponsorshipEnabled()).toBe(false);
  });

  test('top-up limits use documented defaults', () => {
    clearEnv();
    expect(stockSolTopUpLimits()).toEqual({
      perTopUp: 20_000_000,
      perUserDaily: 40_000_000,
      globalDaily: 1_000_000_000,
    });
  });

  test('top-up limits honor env overrides', () => {
    process.env.STOCKS_SOL_TOPUP_LAMPORTS = '5000';
    process.env.STOCKS_SOL_TOPUP_DAILY_LAMPORTS = '9000';
    process.env.STOCKS_SOL_TOPUP_GLOBAL_DAILY_LAMPORTS = '100000';
    expect(stockSolTopUpLimits()).toEqual({
      perTopUp: 5000,
      perUserDaily: 9000,
      globalDaily: 100000,
    });
  });

  test('top-up limits reject invalid values with fallback', () => {
    process.env.STOCKS_SOL_TOPUP_LAMPORTS = '-1';
    process.env.STOCKS_SOL_TOPUP_DAILY_LAMPORTS = 'abc';
    expect(stockSolTopUpLimits().perTopUp).toBe(20_000_000);
    expect(stockSolTopUpLimits().perUserDaily).toBe(40_000_000);
  });

  test('shortfall error carries the documented code and status', () => {
    const error = stockSolShortfallError();
    expect(error.code).toBe('INSUFFICIENT_BALANCE');
    expect(error.status).toBe(400);
    expect(error.message).toContain('0.01 SOL');
  });

  test('ensureStockSolFunding is a no-op when sponsorship is off', async () => {
    clearEnv();
    const result = await ensureStockSolFunding(
      {
        userId: 'u1',
        address: 'addr',
        outputMint: 'mint',
        outputSymbol: 'AAPLx',
        outputTokenProgram: 'token-2022',
        requiredSolUnits: 1_000_000n,
        currentSolUnits: 0n,
      },
      { rpc: 'http://rpc.test', explorer: 'https://solscan.io', cluster: '' } as any,
    );
    expect(result).toEqual({ sponsoredUnits: 0n, createdTokenAccount: false, sponsored: false });
  });

  test('ensureStockSolFunding throws when sponsorship is on but no fee key', async () => {
    process.env.STOCKS_SOL_SPONSORSHIP_ENABLED = 'true';
    await expect(
      ensureStockSolFunding(
        {
          userId: 'u1',
          address: 'addr',
          outputMint: 'mint',
          outputSymbol: 'AAPLx',
          outputTokenProgram: 'token-2022',
          requiredSolUnits: 1_000_000n,
          currentSolUnits: 0n,
        },
        { rpc: 'http://rpc.test', explorer: 'https://solscan.io', cluster: '' } as any,
      ),
    ).rejects.toMatchObject({ code: 'STOCKS_FUNDING_UNAVAILABLE' });
  });
});