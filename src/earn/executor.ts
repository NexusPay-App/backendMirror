import { client } from '../services/auth';
import { chains } from '../config/chains';
import {
  isUserFundedNetwork,
  nativeGasSymbol,
  paymentChain,
  paymentWalletOptions,
} from '../config/mainnetPayments';
import { withBundlerFees } from '../services/evmBundler';
import { EvmPaymentError } from '../services/evmPaymentErrors';
import { privateKeyToAccount } from '../services/signingBoundary';
import { ensureAccountDeployed } from '../services/token';
import { deriveWalletSeed, withWalletKey } from '../services/walletKey';
import { eth_getBalance } from 'thirdweb/rpc';
import { getRpcClient, prepareTransaction, sendTransaction, waitForReceipt } from 'thirdweb';
import { smartWallet } from 'thirdweb/wallets';
import { estimateUserOpGasCost } from 'thirdweb/wallets/smart';
import { evmExplorerTx } from './evm';
import type { EarnChain, PreparedTransaction } from './types';

/**
 * Executes an Earn transaction with the same custody and gas model as payments:
 * EVM calls go through the user's existing smart account (user pays gas), while
 * Solana and Stellar are signed with the user's derived chain key.
 */

export interface ExecutionResult {
  transactionHash: string;
  explorerUrl: string;
}

const MAX_LEGACY_WAIT_MS = 120_000;

async function executeEvm(
  user: { _id: unknown; privateKey?: string; walletAddress?: string },
  prepared: Extract<PreparedTransaction, { kind: 'evm' | 'evm-batch' }>,
): Promise<ExecutionResult> {
  if (!user.privateKey) {
    throw new EvmPaymentError('ACCOUNT_UNAVAILABLE', 'This account cannot sign right now.', 503);
  }
  const chainName = prepared.chain;
  const chainId = chains[chainName as keyof typeof chains]?.id;
  if (!chainId) throw new EvmPaymentError('TRANSFERS_UNAVAILABLE', 'This network is unavailable.', 503);

  const chain = paymentChain(chainName, chainId);
  const options = paymentWalletOptions(chainName, chain);
  if (!options.overrides?.bundlerUrl) {
    throw new EvmPaymentError('TRANSFERS_UNAVAILABLE', `Earn is unavailable on ${chainName} right now.`, 503);
  }

  const personalAccount = privateKeyToAccount({ client, privateKey: user.privateKey });
  const walletOptions = await withBundlerFees(options, client);
  const account = await smartWallet(walletOptions).connect({ client, personalAccount });
  if (user.walletAddress && account.address.toLowerCase() !== user.walletAddress.toLowerCase()) {
    throw new EvmPaymentError(
      'ACCOUNT_UNAVAILABLE',
      'The signing account does not match your NexusPay wallet.',
      503,
    );
  }

  if (isUserFundedNetwork(chainName)) {
    await ensureAccountDeployed(chain, account.address, user.privateKey);
  }

  const calls = prepared.kind === 'evm-batch' ? prepared.calls : [prepared];
  const transactions = calls.map(call =>
    prepareTransaction({
      to: call.to as `0x${string}`,
      data: call.data as `0x${string}`,
      value: BigInt(call.value || '0'),
      chain,
      client,
    }),
  );

  if (isUserFundedNetwork(chainName)) {
    const gasSymbol = nativeGasSymbol(chainName);
    const nativeBalance = await eth_getBalance(getRpcClient({ client, chain }), {
      address: account.address as `0x${string}`,
    });
    if (nativeBalance === 0n) {
      throw new EvmPaymentError(
        'INSUFFICIENT_GAS',
        gasSymbol === 'USDC'
          ? `Add USDC on ${chain.name} to cover the network fee. Arc pays gas in USDC.`
          : `Add ETH on ${chain.name} to your NexusPay wallet to pay the network fee.`,
      );
    }
    const fee = await estimateUserOpGasCost({
      transactions,
      adminAccount: personalAccount,
      client,
      smartWalletOptions: walletOptions,
    });
    if (nativeBalance < fee.wei) {
      throw new EvmPaymentError(
        'INSUFFICIENT_GAS',
        `Your wallet needs about ${fee.ether} ${gasSymbol} on ${chain.name} for this Earn transaction. Add ${gasSymbol} to the address on Receive.`,
      );
    }
  }

  const sent = await sendTransaction({ account, transactions } as any);
  const receipt = await waitForReceipt(sent);
  if (receipt.status !== 'success') {
    const error = new EvmPaymentError(
      'PAYMENT_REVERTED',
      `The ${chain.name} transaction reverted. Nothing was moved; check your balance before retrying.`,
      400,
    ) as EvmPaymentError & { transactionHash?: string };
    error.transactionHash = sent.transactionHash;
    throw error;
  }
  return {
    transactionHash: sent.transactionHash,
    explorerUrl: evmExplorerTx(chainName, sent.transactionHash),
  };
}

async function executeSolana(
  user: { _id: unknown; privateKey?: string },
  prepared: Extract<PreparedTransaction, { kind: 'solana' }>,
): Promise<ExecutionResult> {
  if (!user.privateKey) throw new Error('This account cannot sign right now.');
  const { Connection, Keypair, VersionedTransaction } = await import('@solana/web3.js');
  const transaction = VersionedTransaction.deserialize(Buffer.from(prepared.transaction, 'base64'));
  const seed = deriveWalletSeed(user.privateKey, String(user._id));
  try {
    const keypair = Keypair.fromSeed(seed);
    transaction.sign([keypair]);
  } finally {
    seed.fill(0);
  }

  const rpc = process.env.SOLANA_RPC_URL_MAINNET?.trim();
  if (!rpc) throw new Error('SOLANA_RPC_URL_MAINNET is not set; Solana Earn is unavailable');
  const connection = new Connection(rpc, 'confirmed');
  let signature: string;
  try {
    signature = await connection.sendRawTransaction(transaction.serialize(), { maxRetries: 3 });
  } catch (error) {
    throw cleanChainError(error, 'Solana');
  }
  try {
    const blockhash = await connection.getLatestBlockhash('confirmed');
    const confirmation = await connection.confirmTransaction(
      { signature, ...blockhash },
      'confirmed',
    );
    if (confirmation.value.err) {
      const failure = new Error('The Solana transaction failed on-chain. Nothing was moved.') as Error & {
        transactionHash?: string;
      };
      failure.transactionHash = signature;
      throw failure;
    }
  } catch (error) {
    if ((error as { transactionHash?: string }).transactionHash) throw error;
    throw cleanChainError(error, 'Solana');
  }
  return { transactionHash: signature, explorerUrl: `https://solscan.io/tx/${signature}` };
}

async function executeStellar(
  user: { _id: unknown; privateKey?: string },
  prepared: Extract<PreparedTransaction, { kind: 'stellar' }>,
): Promise<ExecutionResult> {
  if (!user.privateKey) throw new Error('This account cannot sign right now.');
  const { TransactionBuilder, rpc } = await import('@stellar/stellar-sdk');
  const passphrase = 'Public Global Stellar Network ; September 2015';
  const transaction = TransactionBuilder.fromXDR(prepared.xdr, passphrase);
  if (!('signatures' in transaction)) throw new Error('Unexpected Stellar transaction');

  const { resolveStellarAccount } = await import('../services/stellarWallet.js');
  const account = await resolveStellarAccount(user as any, 'mainnet');
  await withWalletKey(user.privateKey, String(user._id), key => {
    transaction.addSignature(account.address, key.sign(transaction.hash()).toString('base64'));
  });

  const server = new rpc.Server(
    process.env.STELLAR_SOROBAN_RPC_URL_MAINNET ||
      process.env.STELLAR_SOROBAN_RPC_URL ||
      'https://mainnet.sorobanrpc.com',
  );
  const submitted = await server.sendTransaction(transaction);
  if (submitted.status === 'ERROR') {
    throw cleanChainError(submitted.errorResult || new Error('Stellar rejected the transaction'), 'Stellar');
  }
  return {
    transactionHash: submitted.hash,
    explorerUrl: `https://stellar.expert/explorer/public/tx/${submitted.hash}`,
  };
}

function cleanChainError(error: unknown, chain: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/insufficient|balance|lamport|fee/i.test(message)) {
    return new Error(`Not enough ${chain} balance to pay the network fee. Add a little and try again.`);
  }
  return new Error(`The ${chain} transaction could not be submitted. Nothing was moved; try again.`);
}

export async function executePrepared(
  user: { _id: unknown; privateKey?: string; walletAddress?: string },
  prepared: PreparedTransaction,
): Promise<ExecutionResult> {
  switch (prepared.kind) {
    case 'evm':
    case 'evm-batch':
      return executeEvm(user, prepared);
    case 'solana':
      return executeSolana(user, prepared);
    case 'stellar':
      return executeStellar(user, prepared);
    default:
      throw new EvmPaymentError('TRANSFERS_UNAVAILABLE', 'This network is unavailable.', 503);
  }
}

export const EARN_EXECUTION_TIMEOUT_MS = MAX_LEGACY_WAIT_MS;

/** Chain-level confirmation used by background reconciliation. */
export async function chainStatus(
  chain: EarnChain,
  protocol: string,
  signature: string,
): Promise<'pending' | 'confirmed' | 'failed'> {
  const { earnAdapters } = await import('./adapters.js');
  const adapter = earnAdapters.get(chain, protocol as any);
  return adapter ? adapter.getTransactionStatus(signature) : 'pending';
}
