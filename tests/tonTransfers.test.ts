jest.mock('../src/utils/txHistoryCache', () => ({ invalidateUserTransactionHistory: jest.fn() }));
jest.mock('../src/services/botchainTransfers', () => ({
  normalizeBotRecipientPhone: (value: string) => value,
}));
jest.mock('../src/models/tonTransfer', () => ({
  TonTransfer: {
    findOne: jest.fn(),
    create: jest.fn(),
    find: jest.fn(),
    aggregate: jest.fn(),
  },
}));
jest.mock('../src/models/models', () => ({ User: { findOne: jest.fn() } }));
jest.mock('../src/models/businessModel', () => ({ Business: { findOne: jest.fn() } }));
jest.mock('../src/services/tonWallet', () => ({
  resolveTonAccount: jest.fn(),
  getTonBalanceUnits: jest.fn(),
  getTonSeqno: jest.fn(),
}));
jest.mock('../src/services/tonRpc', () => ({ getTonClient: jest.fn() }));
jest.mock('../src/services/tonSigner', () => ({
  withTonKey: jest.fn(async (_key: string, _id: string, fn: (key: any) => unknown) =>
    fn({ publicKey: Buffer.alloc(32), secretKey: Buffer.alloc(64) }),
  ),
}));
jest.mock('@ton/ton', () => ({
  WalletContractV4: {
    create: () => ({
      createTransfer: () => ({ hash: () => ({ toString: () => 'ab'.repeat(32) }) }),
    }),
  },
}));

import { TonTransfer } from '../src/models/tonTransfer';
import { resolveTonAccount, getTonBalanceUnits, getTonSeqno } from '../src/services/tonWallet';
import { getTonClient } from '../src/services/tonRpc';
import { submitTonTransfer } from '../src/services/tonTransfers';

const SENDER = `0:${'1'.repeat(64)}`;
const RECIPIENT = `0:${'2'.repeat(64)}`;
const user = { _id: 'user-1', privateKey: 'a'.repeat(64) };
const input = { recipientIdentifier: RECIPIENT, amount: '1' };
let records: any[];
let send: jest.Mock;
const env = { ...process.env };

beforeAll(() => {
  process.env.TON_ENABLED = 'true';
  process.env.TON_NETWORK = 'mainnet';
  process.env.TON_API_KEY = 'test-key';
  process.env.TON_TRANSFERS_ENABLED = 'true';
});

afterAll(() => {
  process.env = { ...env };
});

beforeEach(() => {
  records = [];
  send = jest.fn().mockResolvedValue(undefined);
  (resolveTonAccount as jest.Mock).mockResolvedValue({
    network: 'mainnet',
    address: SENDER,
    addressFriendly: SENDER,
    publicKey: '00'.repeat(32),
    walletVersion: 'v4r2',
    gasMode: 'subsidized',
  });
  (getTonBalanceUnits as jest.Mock).mockResolvedValue(2_000_000_000n);
  (getTonSeqno as jest.Mock).mockResolvedValue(1);
  (getTonClient as jest.Mock).mockReturnValue({ sendExternalMessage: send });
  (TonTransfer.aggregate as jest.Mock).mockResolvedValue([]);
  (TonTransfer.findOne as jest.Mock).mockImplementation(async (query: any) =>
    records.find(
      record =>
        record.userId === query.userId &&
        record.idempotencyKey === query.idempotencyKey &&
        (query.fingerprint === undefined || record.fingerprint === query.fingerprint),
    ),
  );
  (TonTransfer.create as jest.Mock).mockImplementation(async (value: any) => {
    const record = {
      ...value,
      _id: `ton-payment-${records.length + 1}`,
      status: 'preparing',
      save: jest.fn().mockResolvedValue(undefined),
    };
    records.push(record);
    return record;
  });
});

test('an identical retry never signs or broadcasts a second transfer', async () => {
  const first = await submitTonTransfer(user, 'mainnet', input, 'stable-ton-key-0001');
  const second = await submitTonTransfer(user, 'mainnet', input, 'stable-ton-key-0001');
  expect(first).toBe(second);
  expect(send).toHaveBeenCalledTimes(1);
  expect(first.status).toBe('pending');
  expect(first.signedHash).toBe('ab'.repeat(32));
});

test('reusing a key for a different amount is rejected', async () => {
  await submitTonTransfer(user, 'mainnet', input, 'stable-ton-key-0002');
  await expect(
    submitTonTransfer(user, 'mainnet', { ...input, amount: '2' }, 'stable-ton-key-0002'),
  ).rejects.toThrow('different payment');
  expect(send).toHaveBeenCalledTimes(1);
});

test('an ambiguous broadcast is left in review and never resubmitted', async () => {
  send.mockRejectedValue(new Error('timeout'));
  const first = await submitTonTransfer(user, 'mainnet', input, 'stable-ton-key-0003');
  expect(first.status).toBe('review');
  expect(first.signedHash).toBe('ab'.repeat(32));
  expect(first.failureCode).toBe('SUBMISSION_UNCERTAIN');

  await submitTonTransfer(user, 'mainnet', input, 'stable-ton-key-0003');
  expect(send).toHaveBeenCalledTimes(1);
});

test('an EVM recipient is rejected before the ledger row is written', async () => {
  await expect(
    submitTonTransfer(
      user,
      'mainnet',
      { ...input, recipientIdentifier: '0x1111111111111111111111111111111111111111' },
      'stable-ton-key-0004',
    ),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_ADDRESS' });
  expect(TonTransfer.create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

test('a payment above the per-transfer cap is rejected before signing', async () => {
  await expect(
    submitTonTransfer(user, 'mainnet', { ...input, amount: '200' }, 'stable-ton-key-0005'),
  ).rejects.toMatchObject({ code: 'CAP_EXCEEDED' });
  expect(TonTransfer.create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
