/**
 * Real-database tests for the Earn ledger, idempotency, reconciliation and kill
 * switches. These run against a real MongoDB (Docker), not an in-memory mock:
 *
 *   docker run -d --name nexuspay-earn-mongo -p 27018:27017 mongo:7
 *   EARN_TEST_MONGO_URL=mongodb://127.0.0.1:27018/nexuspay_earn_test npx jest tests/earnLedger.db.test.ts
 *
 * The project's ledger is MongoDB (mongoose); there is no Postgres in this
 * stack, so the real datastore is MongoDB.
 */
import mongoose from 'mongoose';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EarnControl } from '../src/models/earnControl';
import { EarnLedgerEntry } from '../src/models/earnLedger';
import {
  EarnLedgerError,
  beginIntent,
  depositsOpen,
  findByIdempotencyKey,
  loadDisabledControls,
  markConfirmed,
  markFailed,
  markSubmitted,
  pendingReconciliation,
  principalExposure,
  recordYieldSnapshot,
  setKillSwitch,
  userPositionLedger,
} from '../src/earn';

jest.setTimeout(60_000);

const MONGO_URL = process.env.EARN_TEST_MONGO_URL || 'mongodb://127.0.0.1:27018/nexuspay_earn_test';
const USER = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();

function intent(overrides: Partial<Parameters<typeof beginIntent>[0]> = {}) {
  return {
    userId: String(USER),
    vaultId: 'aave-v3-base-usdc',
    chain: 'base' as const,
    protocol: 'aave-v3' as const,
    asset: 'USDC' as const,
    type: 'deposit' as const,
    idempotencyKey: `earn:test:${new mongoose.Types.ObjectId()}`,
    amount: '10',
    amountUnits: '10',
    ...overrides,
  };
}

function passingReportDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'earn-db-'));
  const leg = {
    transactionHash: '0xabc',
    explorerUrl: 'https://basescan.org/tx/0xabc',
    ledgerId: 'ledger-1',
    balanceAfter: '10.00',
    confirmedAt: new Date().toISOString(),
  };
  for (const chain of ['base', 'ethereum'] as const) {
    fs.writeFileSync(
      path.join(dir, `${chain}__aave-v3.json`),
      JSON.stringify({
        version: 1,
        chain,
        protocol: 'aave-v3',
        vaultId: `aave-v3-${chain}-usdc`,
        asset: 'USDC',
        amountUsd: 10,
        status: 'passed',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        checks: [{ name: 'preflight green', ok: true }],
        deposit: leg,
        withdraw: leg,
      }),
    );
  }
  return dir;
}

beforeAll(async () => {
  // The mongodb driver loads its OS adapter with a dynamic import, which Jest's
  // CommonJS runtime cannot resolve; `runtimeAdapters` is the driver's documented
  // escape hatch. Production uses the default adapter.
  await mongoose.connect(MONGO_URL, {
    serverSelectionTimeoutMS: 5_000,
    runtimeAdapters: { os: require('os') },
  } as mongoose.ConnectOptions);
  await Promise.all([EarnLedgerEntry.syncIndexes(), EarnControl.syncIndexes()]);
});

afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

beforeEach(async () => {
  await Promise.all([EarnLedgerEntry.deleteMany({}), EarnControl.deleteMany({})]);
  delete process.env.EARN_ENABLE_AAVE_V3;
  delete process.env.EARN_CANARY_REPORT_DIR;
});

describe('earn ledger on a real database', () => {
  test('the unique idempotency index exists in the database', async () => {
    const indexes = await EarnLedgerEntry.collection.indexes();
    expect(indexes.some(index => index.unique && index.key.idempotencyKey === 1)).toBe(true);
  });

  test('an intent is written before it is signed, as pending', async () => {
    const { entry, replayed } = await beginIntent(intent({ idempotencyKey: 'key-one' }));
    expect(replayed).toBe(false);
    const row = await EarnLedgerEntry.findById(entry._id).lean();
    expect(row?.status).toBe('pending');
    expect(row?.transactionHash).toBeUndefined();
  });

  test('the same key replays instead of double-spending', async () => {
    const first = await beginIntent(intent({ idempotencyKey: 'key-replay' }));
    const second = await beginIntent(intent({ idempotencyKey: 'key-replay' }));
    expect(second.replayed).toBe(true);
    expect(String(second.entry._id)).toBe(String(first.entry._id));
    expect(await EarnLedgerEntry.countDocuments({ userId: String(USER) })).toBe(1);
  });

  test('concurrent requests with one key create exactly one row', async () => {
    const input = intent({ idempotencyKey: 'key-race' });
    const results = await Promise.allSettled([
      beginIntent(input),
      beginIntent(input),
      beginIntent(input),
      beginIntent(input),
    ]);
    expect(results.some(result => result.status === 'fulfilled')).toBe(true);
    expect(await EarnLedgerEntry.countDocuments({ idempotencyKey: 'key-race' })).toBe(1);
  });

  test('reusing a key for a different request is rejected', async () => {
    await beginIntent(intent({ idempotencyKey: 'key-conflict', amount: '10' }));
    await expect(
      beginIntent(intent({ idempotencyKey: 'key-conflict', amount: '25' })),
    ).rejects.toThrow(EarnLedgerError);
    await expect(
      beginIntent(intent({ idempotencyKey: 'key-conflict', amount: '25' })),
    ).rejects.toThrow(/already used/);
  });

  test('one chain hash can only belong to one ledger row', async () => {
    const first = await beginIntent(intent());
    const second = await beginIntent(intent());
    await markSubmitted(String(first.entry._id), '0xdeadbeef');
    await expect(markSubmitted(String(second.entry._id), '0xdeadbeef')).rejects.toThrow();
    const rows = await EarnLedgerEntry.find({ transactionHash: '0xdeadbeef' }).lean();
    expect(rows).toHaveLength(1);
  });

  test('terminal states come from confirmation, and failures keep a reason', async () => {
    const { entry } = await beginIntent(intent());
    await markSubmitted(String(entry._id), '0xfeed');
    await markConfirmed(String(entry._id), { explorerUrl: 'https://basescan.org/tx/0xfeed' });
    const confirmed = await EarnLedgerEntry.findById(entry._id).lean();
    expect(confirmed?.status).toBe('confirmed');
    expect(confirmed?.explorerUrl).toBe('https://basescan.org/tx/0xfeed');
    expect(confirmed?.reconciledAt).toBeInstanceOf(Date);

    const failed = await beginIntent(intent());
    await markFailed(String(failed.entry._id), 'INSUFFICIENT_GAS', 'add ETH');
    const row = await EarnLedgerEntry.findById(failed.entry._id).lean();
    expect(row?.status).toBe('failed');
    expect(row?.failureCode).toBe('INSUFFICIENT_GAS');
    expect(row?.failureReason).toBe('add ETH');
  });

  test('reconciliation only picks up non-terminal rows', async () => {
    const pending = await beginIntent(intent());
    const submitted = await beginIntent(intent());
    await markSubmitted(String(submitted.entry._id), '0xaaa');
    const done = await beginIntent(intent());
    await markConfirmed(String(done.entry._id));
    const rows = await pendingReconciliation(10);
    const ids = rows.map(row => String(row._id));
    expect(ids).toContain(String(pending.entry._id));
    expect(ids).toContain(String(submitted.entry._id));
    expect(ids).not.toContain(String(done.entry._id));
  });

  test('principal exposure nets withdrawals against deposits', async () => {
    await beginIntent(intent({ amount: '100' }));
    const { entry } = await beginIntent(intent({ amount: '40', type: 'withdraw' }));
    await markConfirmed(String(entry._id));
    const exposure = await principalExposure(String(USER));
    expect(exposure.byVault.get('aave-v3-base-usdc')).toBe(60);
    expect(exposure.byProtocol.get('aave-v3')).toBe(60);
  });

  test('history stays scoped to one user', async () => {
    await beginIntent(intent());
    await beginIntent(intent({ userId: String(OTHER) }));
    expect(await userPositionLedger(String(USER))).toHaveLength(1);
    expect(await findByIdempotencyKey(String(OTHER), 'nope')).toBeNull();
  });

  test('a daily yield snapshot is written once per day', async () => {
    const input = {
      userId: String(USER),
      vaultId: 'aave-v3-base-usdc',
      chain: 'base' as const,
      protocol: 'aave-v3' as const,
      asset: 'USDC' as const,
      assets: 10.5,
      principal: 10,
      apy: 4,
    };
    await recordYieldSnapshot(input);
    await recordYieldSnapshot({ ...input, assets: 10.75 });
    const rows = await EarnLedgerEntry.find({ type: 'yield' }).lean();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].amount)).toBeCloseTo(0.75, 6);
  });
});

describe('kill switch without a redeploy', () => {
  beforeEach(() => {
    process.env.EARN_ENABLE_AAVE_V3 = 'true';
    process.env.EARN_CANARY_REPORT_DIR = passingReportDir();
  });

  test('a database switch closes deposits immediately and reopens them when removed', async () => {
    expect(depositsOpen('active', await loadDisabledControls(), 'base', 'aave-v3', 'aave-v3-base-usdc')).toBe(
      true,
    );

    await setKillSwitch('protocol:aave-v3', true, 'test-operator', 'drill');
    const closed = await loadDisabledControls();
    expect(closed.has('protocol:aave-v3')).toBe(true);
    expect(depositsOpen('active', closed, 'base', 'aave-v3', 'aave-v3-base-usdc')).toBe(false);

    // Same process, same deploy: only the database changed.
    await setKillSwitch('protocol:aave-v3', false, 'test-operator');
    const reopened = await loadDisabledControls();
    expect(reopened.has('protocol:aave-v3')).toBe(false);
    expect(depositsOpen('active', reopened, 'base', 'aave-v3', 'aave-v3-base-usdc')).toBe(true);
  });

  test('a vault switch only closes that vault', async () => {
    await setKillSwitch('vault:aave-v3-base-usdc', true, 'test-operator');
    const disabled = await loadDisabledControls();
    expect(depositsOpen('active', disabled, 'base', 'aave-v3', 'aave-v3-base-usdc')).toBe(false);
    expect(depositsOpen('active', disabled, 'ethereum', 'aave-v3', 'aave-v3-ethereum-usdc')).toBe(true);
  });

  test('the global switch survives a missing protocol switch', async () => {
    await setKillSwitch('earn:global', true, 'test-operator');
    const disabled = await loadDisabledControls();
    expect(depositsOpen('active', disabled, 'base', 'aave-v3')).toBe(false);
    expect(depositsOpen('active', disabled, 'solana', 'jupiter-lend')).toBe(false);
  });

  test('switch rows record who changed them', async () => {
    await setKillSwitch('protocol:morpho', true, 'ops-42', 'curator review');
    const row = await EarnControl.findOne({ key: 'protocol:morpho' }).lean();
    expect(row?.updatedBy).toBe('ops-42');
    expect(row?.reason).toBe('curator review');
  });
});
