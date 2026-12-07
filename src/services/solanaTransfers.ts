import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { formatAmount, parseAmount } from '../utils/amounts';
import {
  getSolanaConfig,
  SOLANA_DECIMALS,
  SOLANA_QUOTE_TTL_MS,
  type SolanaNetwork,
} from '../config/solana';
import { findChainAsset, type ChainAsset } from '../config/chainAssets';
import { ChainTransfer } from '../models/chainTransfer';
import { User } from '../models/models';
import { ChainPaymentError } from './chainErrors';
import {
  getSolanaAssetBalanceUnits,
  getSolanaBalanceUnits,
  resolveSolanaAccount,
} from './solanaWallet';
import { withWalletKey } from './walletKey';
import { normalizeBotRecipientPhone } from './botchainTransfers';
import { invalidateUserTransactionHistory } from '../utils/txHistoryCache';
import { sendChainTransferReceipt } from './transactionReceipts';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,100}$/;
function fingerprint(value: {
  network: string;
  recipient: string;
  token: string;
  amountUnits: string;
  memo?: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'solana',
        value.network,
        value.recipient,
        value.token,
        value.amountUnits,
        value.memo || '',
      ]),
    )
    .digest('hex');
}

function looksLikeSolanaAddress(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

/** Resolve a Solana address, phone number or email to a recipient address. */
export async function resolveSolanaRecipient(
  network: SolanaNetwork,
  input: { recipientIdentifier?: string },
): Promise<string> {
  const identifier = input.recipientIdentifier?.trim();
  if (!identifier) throw new ChainPaymentError('INVALID_ADDRESS', 'Recipient is required.');
  if (looksLikeSolanaAddress(identifier)) {
    const { PublicKey } = await import('@solana/web3.js');
    try {
      if (new PublicKey(identifier).toBase58() === identifier) return identifier;
    } catch {
      /* Falls through to the address error below. */
    }
  }
  if (/^0x/i.test(identifier) || identifier.length >= 32 || looksLikeSolanaAddress(identifier))
    throw new ChainPaymentError('INVALID_ADDRESS', 'That Solana address is not valid.');

  const phoneOrEmail = identifier.includes('@')
    ? identifier.toLowerCase()
    : normalizeBotRecipientPhone(identifier);
  const recipientUser = await User.findOne(
    identifier.includes('@')
      ? { email: phoneOrEmail }
      : { phoneNumber: phoneOrEmail.startsWith('+') ? phoneOrEmail : `+${phoneOrEmail}` },
  ).select('+privateKey');
  if (!recipientUser)
    throw new ChainPaymentError(
      'RECIPIENT_NOT_FOUND',
      'This recipient is not registered with NexusPay.',
      404,
    );
  return (await resolveSolanaAccount(recipientUser, network)).address;
}

function resolveAsset(network: SolanaNetwork, symbol?: string): ChainAsset {
  const asset = findChainAsset('solana', network, symbol);
  if (!asset)
    throw new ChainPaymentError(
      'UNSUPPORTED_ASSET',
      `${(symbol || '').toUpperCase() || 'That asset'} is not supported on Solana ${network}.`,
      400,
    );
  return asset;
}

async function assertCaps(
  userId: unknown,
  network: SolanaNetwork,
  units: bigint,
  asset: ChainAsset,
) {
  const config = getSolanaConfig(network);
  const native = asset.kind === 'native';
  const key = asset.symbol.replace(/[^A-Z0-9]/g, '');
  const minUnits = native ? config.minSendUnits : 1n;
  const maxUnits = native
    ? config.maxSendUnits
    : parseAmount(process.env[`SOLANA_MAX_SEND_${key}`] || '1000', asset.decimals);
  if (units < minUnits)
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      `The minimum Solana ${asset.symbol} payment is ${formatAmount(minUnits, asset.decimals)}.`,
    );
  if (units > maxUnits)
    throw new ChainPaymentError(
      'CAP_EXCEEDED',
      `This amount exceeds the per-payment ${asset.symbol} limit.`,
    );
}

export async function quoteSolanaTransfer(
  user: { _id: unknown; privateKey?: string },
  network: SolanaNetwork,
  input: { recipientIdentifier: string; amount: string; asset?: string },
) {
  const config = getSolanaConfig(network);
  if (!config.transfersEnabled)
    throw new ChainPaymentError('NETWORK_UNAVAILABLE', 'Solana transfers are not enabled.', 503);

  const asset = resolveAsset(network, input.asset);
  const units = parseAmount(input.amount, asset.decimals);
  const account = await resolveSolanaAccount(user, network);
  const recipient = await resolveSolanaRecipient(network, input);
  if (recipient === account.address)
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      'You cannot send to the same Solana wallet.',
    );
  await assertCaps(user._id, network, units, asset);

  const balance =
    asset.kind === 'native'
      ? await getSolanaBalanceUnits(config, account.address)
      : await getSolanaAssetBalanceUnits(config, account.address, asset);
  const reserved =
    asset.kind === 'native' ? units + config.feeUnits + config.reserveUnits : units;
  if (balance < reserved)
    throw new ChainPaymentError(
      'INSUFFICIENT_BALANCE',
      asset.kind === 'native'
        ? 'Your Solana balance does not cover this amount, the fee and the rent reserve.'
        : `Your ${asset.symbol} balance does not cover this amount.`,
    );
  if (asset.kind !== 'native') {
    const sol = await getSolanaBalanceUnits(config, account.address);
    if (sol < config.feeUnits + config.reserveUnits)
      throw new ChainPaymentError(
        'INSUFFICIENT_BALANCE',
        'Keep a little SOL in this account for the network fee and token-account rent.',
      );
  }

  return {
    recipient,
    amount: formatAmount(units, asset.decimals),
    tokenSymbol: asset.symbol,
    feeCurrency: 'SOL',
    maxNetworkFee: formatAmount(config.feeUnits, SOLANA_DECIMALS),
    totalDebit: formatAmount(reserved, asset.decimals),
    expiresAt: new Date(Date.now() + SOLANA_QUOTE_TTL_MS).toISOString(),
  };
}

/**
 * Sign and submit one Solana transfer. The signature is computable before
 * broadcast, so it is persisted first and an ambiguous send stays in `review`.
 */
export async function submitSolanaTransfer(
  user: { _id: unknown; privateKey?: string },
  network: SolanaNetwork,
  input: { recipientIdentifier?: string; amount: string; asset?: string; memo?: string; senderAddress?: string; expectedRecipientAddress?: string },
  idempotencyKey: string,
) {
  const config = getSolanaConfig(network);
  if (!config.transfersEnabled)
    throw new ChainPaymentError('NETWORK_UNAVAILABLE', 'Solana transfers are not enabled.', 503);
  if (!IDEMPOTENCY_KEY.test(idempotencyKey))
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      'A stable Idempotency-Key of 16-100 characters is required.',
    );

  const asset = resolveAsset(network, input.asset);
  const units = parseAmount(input.amount, asset.decimals);
  const account = await resolveSolanaAccount(user, network);

  if (input.senderAddress && input.senderAddress !== account.address)
    throw new ChainPaymentError(
      'SENDER_MISMATCH',
      'Sender address does not belong to this account.',
      403,
    );

  const recipient = await resolveSolanaRecipient(network, input);
  if (recipient === account.address)
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      'You cannot send to the same Solana wallet.',
    );
  if (input.expectedRecipientAddress && input.expectedRecipientAddress !== recipient)
    throw new ChainPaymentError(
      'RECIPIENT_CHANGED',
      'Recipient changed after approval. Review the payment and confirm again.',
      409,
    );

  await assertCaps(user._id, network, units, asset);

  const print = fingerprint({
    network,
    recipient,
    token: asset.symbol,
    amountUnits: units.toString(),
  });
  const existing = await ChainTransfer.findOne({ userId: user._id, idempotencyKey });
  if (existing) {
    if (existing.fingerprint !== print)
      throw new ChainPaymentError(
        'PAYMENT_IN_PROGRESS',
        'Idempotency-Key already belongs to a different payment.',
        409,
      );
    return existing;
  }

  let record;
  try {
    record = await ChainTransfer.create({
      userId: user._id,
      idempotencyKey,
      fingerprint: print,
      chain: 'solana',
      network,
      sender: account.address,
      recipient,
      token: asset.symbol,
      amount: formatAmount(units, asset.decimals),
      amountUnits: units.toString(),
      memo: input.memo?.trim() || undefined,
    });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const retry = await ChainTransfer.findOne({ userId: user._id, idempotencyKey, fingerprint: print });
    if (retry) return retry;
    throw new ChainPaymentError(
      'PAYMENT_IN_PROGRESS',
      'Another Solana payment from this account requires reconciliation.',
      409,
    );
  }

  try {
    if (!user.privateKey) throw new Error('Solana signing key material is unavailable');
    // Loaded on demand: the Solana SDK pulls an ESM-only dependency that must
    // not be evaluated at module import (API boot, tests).
    const { Connection, PublicKey, SystemProgram, Transaction } = await import(
      '@solana/web3.js'
    );
    let connection: any;
    let from: any;
    let transaction: any;
    if (asset.kind === 'native') {
      connection = new Connection(config.rpc, 'confirmed');
      from = new PublicKey(account.address);
      const to = new PublicKey(recipient);
      const { blockhash } = await connection.getLatestBlockhash('confirmed');
      transaction = new Transaction({ feePayer: from, recentBlockhash: blockhash }).add(
        SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports: Number(units) }),
      );
    } else {
      if (!asset.mint) throw new ChainPaymentError('UNSUPPORTED_ASSET', 'That token is unavailable.', 400);
      const spl = await import('@solana/spl-token');
      connection = new Connection(config.rpc, 'confirmed');
      from = new PublicKey(account.address);
      const to = new PublicKey(recipient);
      const mint = new PublicKey(asset.mint);
      // xStocks are Token-2022 mints; deriving the wrong program strands the ATA.
      const tokenProgram =
        asset.tokenProgram === 'token-2022' ? spl.TOKEN_2022_PROGRAM_ID : spl.TOKEN_PROGRAM_ID;
      const source = spl.getAssociatedTokenAddressSync(mint, from, false, tokenProgram);
      const destination = spl.getAssociatedTokenAddressSync(mint, to, false, tokenProgram);
      const [blockhash, destinationAccount, solBalance] = await Promise.all([
        connection.getLatestBlockhash('confirmed').then((result: any) => result.blockhash),
        connection.getAccountInfo(destination),
        connection.getBalance(from),
      ]);
      // Creating the recipient's token account costs rent; only charge it when absent.
      const rent = destinationAccount
        ? 0
        : asset.tokenProgram === 'token-2022'
          ? 2_500_000
          : 2_039_280;
      if (solBalance < Number(config.feeUnits) + Number(config.reserveUnits) + rent)
        throw new ChainPaymentError(
          'INSUFFICIENT_BALANCE',
          'Keep a little SOL in this account for the network fee and token-account rent.',
        );
      transaction = new Transaction({ feePayer: from, recentBlockhash: blockhash }).add(
        ...(destinationAccount
          ? []
          : [
              spl.createAssociatedTokenAccountIdempotentInstruction(
                from,
                destination,
                to,
                mint,
                undefined,
                tokenProgram,
              ),
            ]),
        spl.createTransferCheckedInstruction(
          source,
          mint,
          destination,
          from,
          Number(units),
          asset.decimals,
          undefined,
          tokenProgram,
        ),
      );
    }

    const signature = await withWalletKey(user.privateKey, String(user._id), key => {
      const signed = key.sign(transaction.serializeMessage());
      transaction.addSignature(from, signed);
      return bs58.encode(signed);
    });

    record.signedHash = signature;
    record.status = 'submitted';
    try {
      await record.save();
    } catch (saveError: any) {
      if (saveError?.code !== 11000) throw saveError;
      record.signedHash = undefined;
      throw new ChainPaymentError(
        'PAYMENT_IN_PROGRESS',
        'Another Solana payment from this account requires reconciliation.',
        409,
      );
    }

    await connection.sendRawTransaction(transaction.serialize(), {
      skipPreflight: false,
      maxRetries: 3,
    });
    record.status = 'pending';
    record.transactionHash = signature;
    await record.save();
  } catch (error) {
    const failure =
      error instanceof ChainPaymentError
        ? error
        : new ChainPaymentError(
            'CHAIN_UNAVAILABLE',
            'The Solana network could not prepare this payment. No new payment was submitted.',
            503,
          );
    console.warn('Solana payment preparation/submission failed', {
      paymentId: String(record._id),
      network,
      code: failure.code,
    });
    record.status = record.signedHash ? 'review' : 'failed';
    record.failureCode = record.signedHash ? 'SUBMISSION_UNCERTAIN' : failure.code;
    record.failureReason = record.signedHash
      ? 'Submission outcome requires reconciliation; do not retry with a new payment key.'
      : failure.message;
    await record.save().catch(() => {});
  }

  await invalidateUserTransactionHistory(record.userId);
  return record;
}

/** Settle an in-flight Solana row from signature status, once. */
export async function reconcileSolanaTransfer(record: any) {
  if (!record.signedHash || ['confirmed', 'failed'].includes(record.status)) return record;
  const previousStatus = record.status;
  try {
    const { Connection } = await import('@solana/web3.js');
    const config = getSolanaConfig(record.network as SolanaNetwork);
    const connection = new Connection(config.rpc, 'confirmed');
    const statuses = await connection.getSignatureStatuses([record.signedHash], {
      searchTransactionHistory: true,
    });
    const status = statuses?.value?.[0];
    if (!status) return record;
    if (status.err) {
      record.status = 'failed';
      record.failureCode = 'TX_FAILED';
      record.failureReason = 'The Solana network rejected this payment.';
    } else if (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized') {
      record.status = 'confirmed';
      record.transactionHash = record.signedHash;
    } else {
      return record;
    }
    await record.save();
    if (record.status !== previousStatus) {
      await invalidateUserTransactionHistory(record.userId);
      if (record.status === 'confirmed') void sendChainTransferReceipt(record);
    }
  } catch (error) {
    console.warn(
      `Solana reconcile ${record.signedHash}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return record;
}

export function publicSolanaTransfer(record: any) {
  const config = getSolanaConfig(record.network);
  return {
    id: String(record._id),
    chain: 'solana' as const,
    network: record.network,
    direction: record.direction || 'outgoing',
    sender: record.sender,
    recipient: record.recipient,
    amount: record.amount,
    amountUnits: record.amountUnits,
    tokenSymbol: record.token,
    memo: record.memo,
    status: record.status,
    actualNetworkFee: record.actualFeeUnits
      ? formatAmount(BigInt(record.actualFeeUnits), SOLANA_DECIMALS)
      : undefined,
    transactionHash: record.transactionHash,
    explorerUrl: record.transactionHash
      ? `${config.explorer}/tx/${record.transactionHash}${config.cluster}`
      : undefined,
    failureReason: record.failureReason,
    failureCode: record.failureCode,
    createdAt: record.createdAt,
  };
}
