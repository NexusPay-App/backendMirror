// Arc (chain 5042) wiring: config surface only — no RPC, no bundler, no keys.
import { paymentCapabilities, FEE_CHAINS } from '../src/config/chains';
import { bundlerUrlFor, isUserFundedChain, isUserFundedNetwork, nativeGasSymbol, paymentChain } from '../src/config/mainnetPayments';
import { getSupportedTokens, tokenConfigs } from '../src/config/tokens';

const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const name of ['MAINNET_BUNDLER_PROVIDER', 'ALCHEMY_API_KEY', 'ARC_BUNDLER_URL', 'ARC_RPC_URL']) {
    savedEnv[name] = process.env[name];
  }
  process.env.MAINNET_BUNDLER_PROVIDER = 'alchemy';
  process.env.ALCHEMY_API_KEY = 'test-key';
  delete process.env.ARC_BUNDLER_URL;
  delete process.env.ARC_RPC_URL;
});
afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test('arc is a sendable network with USDC as its gas token', () => {
  expect(isUserFundedNetwork('arc')).toBe(true);
  expect(isUserFundedChain(5042)).toBe(true);
  expect(nativeGasSymbol('arc')).toBe('USDC');
  expect(nativeGasSymbol('base')).toBe('ETH');
});

test('paymentCapabilities exposes arc with the USDC facade token', () => {
  const arc = paymentCapabilities().find(network => network.id === 'arc');
  expect(arc).toMatchObject({ id: 'arc', chainId: 5042, name: 'Arc', gasToken: 'USDC', transfers: true, gasMode: 'self-funded' });
  const usdc = arc!.tokens.find(token => token.symbol === 'USDC');
  expect(usdc).toMatchObject({ decimals: 6, address: '0x3600000000000000000000000000000000000000' });
});

test('arc uses the Alchemy arc host for the bundler unless overridden', () => {
  expect(bundlerUrlFor('arc')).toBe('https://arc-mainnet.g.alchemy.com/v2/test-key');
  process.env.ARC_BUNDLER_URL = 'https://custom.example/rpc';
  expect(bundlerUrlFor('arc')).toBe('https://custom.example/rpc');
  delete process.env.ARC_BUNDLER_URL;
});

test('arc payment chain is native USDC with 18 decimals', () => {
  const chain = paymentChain('arc', 999);
  expect(chain.id).toBe(5042);
  expect(chain.nativeCurrency).toMatchObject({ symbol: 'USDC', decimals: 18 });
});

test('arc token set is exactly USDC behind the Circle facade', () => {
  expect(getSupportedTokens('arc')).toEqual(['USDC']);
  expect(tokenConfigs.arc.USDC).toMatchObject({ decimals: 6, address: '0x3600000000000000000000000000000000000000' });
});

test('arc joins the fee-sweep chain set through userFundedNetworks', () => {
  expect(FEE_CHAINS).toContain('arc');
});
