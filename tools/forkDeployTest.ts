/* Throwaway: exercise ensureAccountDeployed against an anvil Arbitrum fork.
   Run: npx tsx tools/forkDeployTest.ts   (anvil fork must be on :8545) */
import 'dotenv/config';
import { defineChain, getContract, readContract } from 'thirdweb';
import { privateKeyToAccount } from 'thirdweb/wallets';
import { createPublicClient, http, formatEther } from 'viem';

const ANVIL0_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ANVIL0_ADDR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const PERSONAL_KEY =
  '0x2222222222222222222222222222222222222222222222222222222222222222';
const PERSONAL_KEY_2 =
  '0x3333333333333333333333333333333333333333333333333333333333333333';
const FACTORY = '0x85e23b94e7F5E9cC1fF78BCe78cfb15B81f0DF00';

async function main() {
  process.env.LEGACY_SIGNER_ENABLED = 'true';
  process.env.DEV_PLATFORM_WALLET_PRIVATE_KEY = ANVIL0_KEY;
  // Empty-string (not delete): config/env.ts re-runs dotenv.config() on import,
  // which re-injects any key that was deleted from process.env.
  process.env.PLATFORM_WALLET_PRIVATE_KEY = '';
  process.env.PROD_PLATFORM_WALLET_PRIVATE_KEY = '';
  process.env.PLATFORM_WALLET_PRIMARY_KEY = '';
  process.env.FEES_WALLET_PRIVATE_KEY = '';

  const { ensureAccountDeployed } = await import('../src/services/token');
  const { client } = await import('../src/services/auth');

  const chain = defineChain({
    id: 99999,
    name: 'local-fork',
    rpc: 'http://127.0.0.1:8545',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  });
  const rpc = createPublicClient({ transport: http('http://127.0.0.1:8545') });

  const counterfactualOf = async (personalKey: string) => {
    const admin = privateKeyToAccount({ client, privateKey: personalKey });
    const factory = getContract({ client, chain, address: FACTORY as `0x${string}` });
    return readContract({
      contract: factory,
      method: 'function getAddress(address admin, bytes salt) view returns (address)',
      params: [admin.address, '0x'],
    });
  };

  const target = await counterfactualOf(PERSONAL_KEY);
  console.log('[test] counterfactual =', target);
  const before = await rpc.getBalance({ address: ANVIL0_ADDR });

  console.log('[test] calling ensureAccountDeployed (platform payer = anvil#0)...');
  await ensureAccountDeployed(chain, target, PERSONAL_KEY);

  const code = await rpc.getCode({ address: target });
  const after = await rpc.getBalance({ address: ANVIL0_ADDR });
  const deployed = typeof code === 'string' && code.length > 2;
  console.log('[test] account has code =', deployed, '| payer spent =', formatEther(before - after), 'ETH');
  if (!deployed) throw new Error('FAIL: account has no code after deploy');

  console.log('[test] negative path (no funded payers)...');
  process.env.DEV_PLATFORM_WALLET_PRIVATE_KEY = '';
  const target2 = await counterfactualOf(PERSONAL_KEY_2);
  let caught: unknown;
  try {
    await ensureAccountDeployed(chain, target2, PERSONAL_KEY_2);
  } catch (error) {
    caught = error;
  }
  const err = caught as { message?: string } | undefined;
  if (!err?.message) throw new Error('FAIL: expected INSUFFICIENT_GAS, got success');
  if (!/few minutes or contact support/.test(err.message)) {
    throw new Error('FAIL: message not updated -> ' + err.message);
  }
  console.log('[test] negative path threw updated message OK');

  console.log('[test] ALL PASS');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error('[test] FAILED:', error?.message || error);
    process.exit(1);
  },
);
