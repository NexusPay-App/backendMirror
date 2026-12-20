process.env.SOLANA_RPC_URL_MAINNET ??= 'https://api.mainnet-beta.solana.com';

jest.mock('../src/models/models', () => ({
  User: {
    findById: jest.fn(() => ({
      select: jest.fn().mockResolvedValue({ _id: 'user1', privateKey: 'secret' }),
    })),
  },
}));

jest.mock('../src/services/solanaWallet', () => ({
  resolveSolanaAccount: jest.fn().mockResolvedValue({ address: '11111111111111111111111111111111' }),
}));

import { JupiterLendAdapter } from '../src/earn/adapters/jupiterLend';

const TOKENS = [
  {
    address: '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D',
    assetAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    decimals: 6,
    totalAssets: '142800000000000',
    totalSupply: '140000000000000',
    supplyRate: '510',
    rewardsRate: '232',
    totalRate: '742',
    liquiditySupplyData: { withdrawalLimit: '38200000000000' },
  },
];

describe('Jupiter Lend adapter', () => {
  const adapter = new JupiterLendAdapter();
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn() as any;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('getVault maps rates, TVL, and liquidity', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => TOKENS,
    });
    const vault = await adapter.getVault('jupiter-lend-solana-usdc');
    expect(vault.asset).toBe('USDC');
    expect(vault.status).toBe('active');
    expect(vault.apy?.base).toBe(5.1);
    expect(vault.apy?.incentive).toBe(2.32);
    expect(vault.apy?.total).toBe(7.42);
    expect(vault.tvlUsd).toBeGreaterThan(1_000_000);
    expect(vault.availableLiquidityUsd).not.toBeNull();
  });

  test('listVaults returns only registered vaults', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => TOKENS,
    });
    const vaults = await adapter.listVaults(['USDC']);
    expect(vaults).toHaveLength(1);
    expect(vaults[0].id).toBe('jupiter-lend-solana-usdc');
  });

  test('getPosition maps underlying assets', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          {
            token: { address: '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D', decimals: 6 },
            ownerAddress: '11111111111111111111111111111111',
            shares: '10000000',
            underlyingAssets: '10500000',
          },
        ],
      })
      .mockResolvedValueOnce({ ok: true, json: async () => TOKENS }); // getVault inside getPosition
    const position = await adapter.getPosition('user1', 'jupiter-lend-solana-usdc');
    expect(position).not.toBeNull();
    expect(position!.assets).toBe('10.5');
    expect(position!.shares).toBe('10');
  });

  test('prepareDeposit sends the right body', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({ ok: true, json: async () => TOKENS }) // tokenFor
      .mockResolvedValueOnce({ ok: true, json: async () => ({ transaction: 'AAAA' }) }); // deposit
    const quote = await adapter.prepareDeposit({
      userId: 'user1',
      vaultId: 'jupiter-lend-solana-usdc',
      amount: '10',
      idempotencyKey: 'k',
    });
    expect(quote.transaction).toMatchObject({ chain: 'solana', kind: 'solana', transaction: 'AAAA' });
    const depositCall = (global.fetch as jest.Mock).mock.calls[1];
    const body = JSON.parse(depositCall[1].body);
    expect(body.asset).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(body.amount).toBe('10000000');
    expect(body.signer).toBe('11111111111111111111111111111111');
  });

  test('explorerUrl points to solscan', () => {
    expect(adapter.explorerUrl('sig123')).toBe('https://solscan.io/tx/sig123');
  });
});