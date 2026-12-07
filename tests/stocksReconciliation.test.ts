import { jest } from '@jest/globals';

const mockConnection = {
  getSignatureStatuses: jest.fn(),
  getBlockHeight: jest.fn(),
  sendRawTransaction: jest.fn(),
  simulateTransaction: jest.fn(),
};

jest.mock('@solana/web3.js', () => ({
  Connection: jest.fn(() => mockConnection),
  PublicKey: jest.fn(() => ({ toBase58: () => 'pubkey' })),
  VersionedTransaction: {
    deserialize: jest.fn(() => ({
      message: { serialize: () => Buffer.from('msg') },
      addSignature: jest.fn(),
      serialize: () => Buffer.from('tx'),
    })),
  },
}));

jest.mock('../src/config/solana', () => ({
  getSolanaConfig: () => ({ rpc: 'http://rpc.test', explorer: 'https://solscan.io', cluster: '' }),
  SOLANA_DECIMALS: 9,
}));

jest.mock('../src/services/solanaWallet', () => ({
  getSolanaBalanceUnits: jest.fn(async () => 1_000_000_000n),
  getSolanaAssetBalanceUnits: jest.fn(async () => 100_000_000n),
  resolveSolanaAccount: jest.fn(async () => ({ address: 'addr', privateKey: 'key' })),
}));

jest.mock('../src/services/walletKey', () => ({
  withWalletKey: jest.fn(async (_key: any, _id: any, fn: any) =>
    fn({ sign: () => Buffer.from('sig'), publicKey: 'pubkey' }),
  ),
}));

jest.mock('../src/stocks/stockOrder', () => ({
  StockOrder: {
    findOne: jest.fn(),
    find: jest.fn(() => ({
    limit: jest.fn(() => Promise.resolve([])),
    catch: jest.fn((fn: any) => fn()),
  })),
    create: jest.fn(),
  },
  STOCK_ACTIVE_STATUSES: ['preparing', 'submitted', 'pending', 'review'],
}));

jest.mock('../src/stocks/market', () => ({
  getStockSnapshot: jest.fn(async () => ({
    symbol: 'AAPLx',
    available: true,
    priceUsd: 245.67,
    multiplier: 1,
    tradingHalted: false,
    paused: false,
  })),
  multiplierPpm: (m: number) => Math.round(m * 1_000_000),
  displayToRawUnits: (u: bigint) => u,
  rawToDisplayUnits: (u: bigint) => u,
}));

jest.mock('../src/stocks/jupiterClient', () => ({
  requestJupiterQuote: jest.fn(async () => ({
    inAmount: '10000000',
    outAmount: '100000000',
    otherAmountThreshold: '99500000',
    priceImpactPct: '0.1',
    swapTransaction: 'AAAA',
    lastValidBlockHeight: 100,
  })),
  buildJupiterSwap: jest.fn(async () => ({
    swapTransaction: Buffer.from('AAAA').toString('base64'),
    lastValidBlockHeight: 100,
    simulationError: null,
  })),
}));

jest.mock('../src/stocks/compliance', () => ({
  assertStockEligible: jest.fn(async () => ({ country: '' })),
}));
jest.mock('../src/stocks/consent', () => ({
  requireStockConsent: jest.fn(async () => ({ accepted: true })),
}));
jest.mock('../src/stocks/limits', () => ({
  assertStockBetaAccess: jest.fn(),
  assertStockDailyCap: jest.fn(async () => undefined),
}));
jest.mock('../src/stocks/ipGeo', () => ({
  assertStockRegionAllowed: jest.fn(() => ''),
  requestCountry: () => '',
}));
jest.mock('../src/stocks/solFunding', () => ({
  ensureStockSolFunding: jest.fn(async () => ({
    sponsoredUnits: 0n,
    createdTokenAccount: false,
    sponsored: false,
  })),
  stockSolShortfallError: () =>
    new (require('../src/services/chainErrors').ChainPaymentError)(
      'INSUFFICIENT_BALANCE',
      'sol',
      400,
    ),
  stockSolSponsorshipEnabled: () => false,
}));
jest.mock('../src/stocks/observability', () => ({
  stockLog: jest.fn(),
  stockAlert: jest.fn(async () => undefined),
}));
jest.mock('../src/stocks/controls', () => ({
  assertStockTradingEnabled: jest.fn(async () => ({ enabled: true })),
}));

import { reconcileStockOrder, reconcileStaleStockOrders, submitStockOrder } from '../src/stocks/stockOrders';
import { StockOrder } from '../src/stocks/stockOrder';

const user = { _id: 'u1', privateKey: 'key' };

beforeEach(() => {
  process.env.STOCK_MAX_QUOTE_DEVIATION_BPS = '100000';
  jest.clearAllMocks();
  mockConnection.getSignatureStatuses.mockReset();
  mockConnection.getBlockHeight.mockReset();
  mockConnection.sendRawTransaction.mockReset();
  mockConnection.simulateTransaction.mockReset();
  mockConnection.simulateTransaction.mockResolvedValue({ value: { err: null } });
});

test('reconciles a confirmed signature to confirmed', async () => {
  const record: any = {
    _id: 'o1',
    signedHash: 'sig1',
    status: 'pending',
    lastValidBlockHeight: 100,
    save: jest.fn(async () => {}),
    submittedAt: new Date(),
  };
  mockConnection.getSignatureStatuses.mockResolvedValue({
    value: [{ confirmationStatus: 'confirmed', err: null }],
  });
  const result = await reconcileStockOrder(record);
  expect(result.status).toBe('confirmed');
  expect(record.save).toHaveBeenCalled();
});

test('reconciles an expired blockhash with no signature to TX_EXPIRED', async () => {
  const record: any = {
    _id: 'o2',
    signedHash: 'sig2',
    status: 'review',
    lastValidBlockHeight: 100,
    save: jest.fn(async () => {}),
    submittedAt: new Date(),
  };
  mockConnection.getSignatureStatuses.mockResolvedValue({ value: [null] });
  mockConnection.getBlockHeight.mockResolvedValue(200);
  const result = await reconcileStockOrder(record);
  expect(result.status).toBe('failed');
  expect(result.failureCode).toBe('TX_EXPIRED');
});

test('keeps an in-validity unknown signature in review', async () => {
  const record: any = {
    _id: 'o3',
    signedHash: 'sig3',
    status: 'review',
    lastValidBlockHeight: 100,
    save: jest.fn(async () => {}),
    submittedAt: new Date(),
  };
  mockConnection.getSignatureStatuses.mockResolvedValue({ value: [null] });
  mockConnection.getBlockHeight.mockResolvedValue(105);
  const result = await reconcileStockOrder(record);
  expect(result.status).toBe('review');
  expect(result.reviewAttempts).toBe(1);
});

test('reconcileStaleStockOrders reports checked rows', async () => {
  const row: any = {
    _id: 'o4',
    signedHash: 'sig4',
    status: 'pending',
    lastValidBlockHeight: 100,
    save: jest.fn(async () => {}),
    submittedAt: new Date(),
  };
  (StockOrder.find as jest.Mock).mockImplementation(() => ({
    limit: jest.fn(() => Promise.resolve([row])),
  }));
  mockConnection.getSignatureStatuses.mockResolvedValue({
    value: [{ confirmationStatus: 'finalized', err: null }],
  });
  const result = await reconcileStaleStockOrders({ olderThanMs: 0 });
  expect(result.checked).toBe(1);
  expect(result.unresolved).toBe(0);
});

test('an ambiguous send leaves the order in review with SUBMISSION_UNCERTAIN', async () => {
  const record: any = {
    _id: 'o6',
    save: jest.fn(async () => {}),
    signedHash: undefined,
  };
  (StockOrder.findOne as jest.Mock).mockResolvedValue(null);
  (StockOrder.create as jest.Mock).mockResolvedValue(record);
  mockConnection.sendRawTransaction.mockRejectedValue(new Error('network blip'));
  mockConnection.simulateTransaction.mockResolvedValue({ value: { err: null } });

  await expect(
    submitStockOrder(user as any, { symbol: 'AAPLx', side: 'check-in', stablecoin: 'USDC', amount: '10' }, 'key-1234567890123456'),
  ).resolves.toBe(record);
  expect(record.status).toBe('review');
  expect(record.failureCode).toBe('SUBMISSION_UNCERTAIN');
});

test('a second order while one is in flight is rejected as PAYMENT_IN_PROGRESS', async () => {
  const inFlight: any = { _id: 'o7', status: 'review', fingerprint: 'fp', save: jest.fn() };
  // idempotency lookup returns null, then in-flight lookup returns the row.
  (StockOrder.findOne as jest.Mock)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(inFlight);
  (StockOrder.create as jest.Mock).mockResolvedValue(inFlight);

  await expect(
    submitStockOrder(user as any, { symbol: 'AAPLx', side: 'check-in', stablecoin: 'USDC', amount: '10' }, 'anotherkey-1234567890'),
  ).rejects.toMatchObject({ code: 'PAYMENT_IN_PROGRESS' });
});

test('an identical idempotency key replays the original order without re-sending', async () => {
  const { createHash } = require('node:crypto');
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(['stocks', 'mainnet', 'check-in', 'AAPLx', 'USDC', '10']))
    .digest('hex');
  const record: any = {
    _id: 'o-replay',
    idempotencyKey: 'key-1234567890123456',
    fingerprint,
    status: 'pending',
    signedHash: 'sig-replay',
    save: jest.fn(async () => {}),
  };
  (StockOrder.findOne as jest.Mock).mockResolvedValue(record);
  (StockOrder.create as jest.Mock).mockResolvedValue(record);

  const result = await submitStockOrder(
    user as any,
    { symbol: 'AAPLx', side: 'check-in', stablecoin: 'USDC', amount: '10' },
    'key-1234567890123456',
  );
  expect(result).toBe(record);
  expect(StockOrder.create).not.toHaveBeenCalled();
  expect(mockConnection.sendRawTransaction).not.toHaveBeenCalled();
});

test('reconcileStockOrder does nothing for already confirmed records', async () => {
  const record: any = { _id: 'o5', signedHash: 'sig5', status: 'confirmed', save: jest.fn() };
  const result = await reconcileStockOrder(record);
  expect(result.status).toBe('confirmed');
  expect(mockConnection.getSignatureStatuses).not.toHaveBeenCalled();
});
