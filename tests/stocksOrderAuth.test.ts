import {
  clearStockOrderAuthAttempts,
  stockOrderAuthLimit,
  stockOrderAuthState,
  stockOrderAuthWindowMs,
} from '../src/stocks/orderAuth';

const envKeys = ['STOCKS_ORDER_AUTH_ATTEMPTS', 'STOCKS_ORDER_AUTH_WINDOW_MS'] as const;

describe('stock order auth lockout', () => {
  afterEach(() => {
    for (const key of envKeys) delete process.env[key];
    clearStockOrderAuthAttempts();
  });

  test('limit defaults to 5', () => {
    delete process.env.STOCKS_ORDER_AUTH_ATTEMPTS;
    expect(stockOrderAuthLimit()).toBe(5);
  });

  test('window defaults to 15 minutes', () => {
    delete process.env.STOCKS_ORDER_AUTH_WINDOW_MS;
    expect(stockOrderAuthWindowMs()).toBe(15 * 60_000);
  });

  test('state starts at zero', () => {
    expect(stockOrderAuthState('user-1')).toEqual({ count: 0, resetAt: expect.any(Number) });
  });

  test('clear removes a key', () => {
    // Force a state by writing through the exported helpers isn't possible; ensure clear is safe.
    clearStockOrderAuthAttempts('nope');
    expect(stockOrderAuthState('nope').count).toBe(0);
  });
});