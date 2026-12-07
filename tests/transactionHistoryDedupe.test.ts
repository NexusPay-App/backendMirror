jest.mock('../src/middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { _id: 'user-1', walletAddress: '0x1111111111111111111111111111111111111111' };
    next();
  },
}));
jest.mock('../src/middleware/rateLimiting', () => ({
  transactionHistoryLimiter: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../src/utils/redis', () => ({
  redis: {
    get: jest.fn().mockResolvedValue(null),
    setex: jest.fn().mockResolvedValue('OK'),
    keys: jest.fn().mockResolvedValue([]),
    del: jest.fn().mockResolvedValue(0),
  },
  isRedisConnected: () => true,
}));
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
jest.mock('../src/services/onChainHistory', () => ({
  fetchOnChainTransfers: jest.fn(),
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
import { fetchOnChainTransfers } from '../src/services/onChainHistory';

const app = express().use(express.json()).use('/api/transactions', routes);

/** Awaitable + chainable find() stub covering both the page query
 * (.sort().skip().limit()) and the dedup-hash query (.select().limit().lean()). */
const emptyFindChain = () => {
  const chain: any = {};
  chain.sort = () => chain;
  chain.skip = () => chain;
  chain.limit = () => chain;
  chain.select = () => chain;
  chain.lean = () => Promise.resolve([]);
  chain.then = (onFulfilled: any, onRejected: any) => Promise.resolve([]).then(onFulfilled, onRejected);
  return chain;
};

const TX_HASH = `0x${'ab'.repeat(31)}cd`;
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';

beforeEach(() => {
  jest.clearAllMocks();
  (Escrow.countDocuments as jest.Mock).mockResolvedValue(0);
  (Escrow.find as jest.Mock).mockImplementation(() => emptyFindChain());
  (BotTransfer.find as jest.Mock).mockImplementation(() => emptyFindChain());
});

describe('transaction history on-chain merge', () => {
  test('collapses transfer events that share one id and sums their amounts', async () => {
    (fetchOnChainTransfers as jest.Mock).mockResolvedValue([
      {
        chain: 'arbitrum',
        txHash: TX_HASH,
        direction: 'outgoing',
        tokenSymbol: 'USDC',
        amount: 10,
        createdAt: new Date('2026-11-10T10:00:00Z'),
        fromAddress: '0x1111111111111111111111111111111111111111',
        toAddress: '0x2222222222222222222222222222222222222222',
        contractAddress: USDC,
        kind: 'erc20',
      },
      {
        chain: 'arbitrum',
        txHash: TX_HASH,
        direction: 'outgoing',
        tokenSymbol: 'USDC',
        amount: 5,
        createdAt: new Date('2026-11-10T10:00:00Z'),
        fromAddress: '0x1111111111111111111111111111111111111111',
        toAddress: '0x3333333333333333333333333333333333333333',
        contractAddress: USDC,
        kind: 'erc20',
      },
    ]);

    const response = await request(app).get('/api/transactions/history?page=1&limit=10');
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);

    const rows = response.body.data.transactions as any[];
    const ids = rows.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);

    const merged = rows.filter((row) => String(row.id).startsWith('onchain:'));
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe(`onchain:arbitrum:${TX_HASH}:${USDC}:outgoing`);
    expect(merged[0].token.amount).toBe(15);
    expect(merged[0].blockchain.txHash).toBe(TX_HASH);
    expect(merged[0].status).toBe('completed');
  });

  test('keeps distinct transfer events on distinct ids', async () => {
    (fetchOnChainTransfers as jest.Mock).mockResolvedValue([
      {
        chain: 'arbitrum',
        txHash: TX_HASH,
        direction: 'outgoing',
        tokenSymbol: 'USDC',
        amount: 10,
        createdAt: new Date('2026-11-10T10:00:00Z'),
        fromAddress: '0x1111111111111111111111111111111111111111',
        toAddress: '0x2222222222222222222222222222222222222222',
        contractAddress: USDC,
        kind: 'erc20',
      },
      {
        chain: 'base',
        txHash: TX_HASH,
        direction: 'incoming',
        tokenSymbol: 'USDC',
        amount: 3,
        createdAt: new Date('2026-11-10T11:00:00Z'),
        fromAddress: '0x4444444444444444444444444444444444444444',
        toAddress: '0x1111111111111111111111111111111111111111',
        contractAddress: USDC,
        kind: 'erc20',
      },
    ]);

    const response = await request(app).get('/api/transactions/history?page=1&limit=10');
    expect(response.status).toBe(200);

    const rows = response.body.data.transactions as any[];
    const ids = rows.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(rows).toHaveLength(2);
  });
});
