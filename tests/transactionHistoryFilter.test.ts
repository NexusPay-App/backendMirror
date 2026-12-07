jest.mock('../src/middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { _id: 'user-1' };
    next();
  },
}));
jest.mock('../src/middleware/rateLimiting', () => ({
  transactionHistoryLimiter: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../src/utils/redis', () => ({
  redis: { get: jest.fn().mockResolvedValue(null), setex: jest.fn().mockResolvedValue('OK') },
  isRedisConnected: () => true,
}));
// The in-memory snapshot is the same 2-minute cache Redis provides; these
// tests assert query building, so every request must reach the query layer.
jest.mock('../src/utils/txHistoryCache', () => ({
  memHistoryCached: jest.fn().mockReturnValue(null),
  memHistoryStore: jest.fn(),
  invalidateUserTransactionHistory: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/rates', () => ({
  getConversionRateWithCaching: jest.fn().mockResolvedValue(129),
  getRateQuote: jest.fn().mockResolvedValue({ rate: 129 }),
  getUsdRate: jest.fn().mockResolvedValue(1),
}));
jest.mock('../src/services/botchainTransfers', () => ({
  reconcileBotTransfer: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/platformWallet', () => ({
  getWalletBalance: jest.fn().mockResolvedValue({}),
}));
jest.mock('../src/models/escrowModel', () => ({
  Escrow: {
    countDocuments: jest.fn(),
    find: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    findOne: jest.fn(),
  },
}));
jest.mock('../src/models/botTransfer', () => ({
  BotTransfer: { find: jest.fn(), countDocuments: jest.fn() },
}));

import express from 'express';
import request from 'supertest';
import routes from '../src/routes/transactionRoutes';
import { Escrow } from '../src/models/escrowModel';
import { BotTransfer } from '../src/models/botTransfer';

const app = express().use(express.json()).use('/api/transactions', routes);

const emptyFindChain = () => ({
  sort: jest.fn().mockReturnValue({
    skip: jest.fn().mockReturnValue({
      limit: jest.fn().mockResolvedValue([]),
    }),
    limit: jest.fn().mockResolvedValue([]),
  }),
});

beforeEach(() => {
  jest.clearAllMocks();
  (Escrow.countDocuments as jest.Mock).mockResolvedValue(0);
  (Escrow.find as jest.Mock).mockImplementation(() => emptyFindChain());
  (BotTransfer.find as jest.Mock).mockReturnValue({
    sort: jest.fn().mockReturnValue({
      limit: jest.fn().mockResolvedValue([]),
    }),
  });
});

test('accepts every status chip the transactions page can send', async () => {
  for (const status of ['completed', 'pending', 'processing', 'failed']) {
    const response = await request(app).get(`/api/transactions/history?status=${status}`);
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.summary.filters.status).toBe(status);
  }
});

test('rejects an unknown status filter', async () => {
  const response = await request(app).get('/api/transactions/history?status=bogus');
  expect(response.status).toBe(400);
  expect(response.body.success).toBe(false);
  expect(response.body.error.code).toBe('VALIDATION_ERROR');
});

test('applies status to the escrow query so only matching rows are counted', async () => {
  let capturedQuery: any = null;
  (Escrow.countDocuments as jest.Mock).mockImplementation((query: any) => {
    capturedQuery = query;
    return Promise.resolve(0);
  });
  (Escrow.find as jest.Mock).mockImplementation((query: any) => {
    capturedQuery = query;
    return emptyFindChain();
  });

  await request(app).get('/api/transactions/history?status=processing');
  expect(capturedQuery).toMatchObject({ userId: 'user-1', status: 'processing' });
  expect(Escrow.countDocuments).toHaveBeenCalledWith(
    expect.objectContaining({ userId: 'user-1', status: 'processing' }),
  );
});

test('empty history still returns a stable page-1 payload', async () => {
  const response = await request(app).get('/api/transactions/history');
  expect(response.status).toBe(200);
  expect(response.body.data.transactions).toEqual([]);
  expect(response.body.data.summary).toMatchObject({ total: 0, page: 1, limit: 10 });
});
