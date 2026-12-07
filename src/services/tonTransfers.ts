import { createHash } from 'node:crypto';
import { Address, beginCell, internal, SendMode, type Cell } from '@ton/core';
import { WalletContractV4 } from '@ton/ton';
import { formatAmount, parseAmount } from '../utils/amounts';
import {
  getTonConfig,
  TON_DECIMALS,
  TON_GAS_RESERVE,
  TON_MIN_SEND,
  TON_QUOTE_TTL_MS,
  type TonNetwork,
} from '../config/ton';
import { TonTransfer } from '../models/tonTransfer';
import { invalidateUserTransactionHistory } from '../utils/txHistoryCache';
import { User } from '../models/models';
import { Business } from '../models/businessModel';
import {
  getTonBalanceUnits,
  getTonSeqno,
  resolveTonAccount,
  type TonAccountSummary,
} from './tonWallet';
import { getTonClient } from './tonRpc';
import { withTonKey } from './tonSigner';
import { TonPaymentError, tonPaymentError } from './tonErrors';
import { normalizeBotRecipientPhone } from './botchainTransfers';
import { parseTonAddress, sanitizeTonMemo } from './tonAddress';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,100}$/;
export function tonTransferFingerprint(value: {
  network: string;
  recipient: string;
  amountUnits: string;
  memo?: string;
  merchantId?: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        value.network,
        value.recipient,
        'TON',
        value.amountUnits,
        value.memo || '',
        value.merchantId || '',
      ]),
    )
    .digest('hex');
}

/** Resolve an address, phone number, email or merchant to a TON recipient. */
export async function resolveTonRecipient(
  network: TonNetwork,
  input: { recipientIdentifier?: string; merchantId?: string },
): Promise<string> {
  if (input.merchantId) {
    const business = await Business.findOne({ merchantId: input.merchantId }).select('+privateKey');
    if (!business) throw new TonPaymentError('RECIPIENT_NOT_FOUND', 'Merchant not found.', 404);
    return (await resolveTonAccount(business, network, 'business')).address;
  }
  const identifier = input.recipientIdentifier?.trim();
  if (!identifier) throw new TonPaymentError('INVALID_ADDRESS', 'Recipient is required.');

  // Anything address-shaped goes through the strict parser first, so an EVM
  // address can never fall through to the phone/email lookup.
  if (
    /^0x/i.test(identifier) ||
    identifier.includes(':') ||
    /^[EUkK0]Q[A-Za-z0-9_-]{46}$/.test(identifier)
  )
    return parseTonAddress(identifier, network).raw;

  const phoneOrEmail = identifier.includes('@')
    ? identifier.toLowerCase()
    : normalizeBotRecipientPhone(identifier);
  const recipientUser = await User.findOne(
    identifier.includes('@')
      ? { email: phoneOrEmail }
      : { phoneNumber: phoneOrEmail.startsWith('+') ? phoneOrEmail : `+${phoneOrEmail}` },
  ).select('+privateKey');
  if (!recipientUser)
    throw new TonPaymentError(
      'RECIPIENT_NOT_FOUND',
      'This recipient is not registered with NexusPay.',
      404,
    );
  return (await resolveTonAccount(recipientUser, network)).address;
}

async function assertCaps(userId: unknown, network: TonNetwork, units: bigint) {
  const config = getTonConfig(network);
  if (units < TON_MIN_SEND)
    throw new TonPaymentError('INVALID_PAYMENT', 'The minimum TON payment is 0.001 TON.');
  if (units > config.maxSendUnits)
    throw new TonPaymentError('CAP_EXCEEDED', 'This amount exceeds the per-payment TON limit.');
}

export async function quoteTonTransfer(
  user: { _id: unknown; privateKey?: string },
  network: TonNetwork,
  input: { recipientIdentifier?: string; merchantId?: string; amount: string },
) {
  const config = getTonConfig(network);
  if (!config.transfersEnabled)
    throw new TonPaymentError('NETWORK_UNAVAILABLE', 'TON transfers are not enabled.', 503);

  const units = parseAmount(input.amount, TON_DECIMALS);
  const account = await resolveTonAccount(user, network);
  const recipient = await resolveTonRecipient(network, input);
  await assertCaps(user._id, network, units);

  const balance = await getTonBalanceUnits(network, account.address);
  if (balance < units + TON_GAS_RESERVE)
    throw new TonPaymentError(
      'INSUFFICIENT_BALANCE',
      'Your TON balance does not cover this amount plus the network fee.',
    );

  return {
    recipient,
    amount: formatAmount(units, TON_DECIMALS),
    tokenSymbol: 'TON' as const,
    feeCurrency: 'TON',
    maxNetworkFee: formatAmount(TON_GAS_RESERVE, TON_DECIMALS),
    totalDebit: formatAmount(units + TON_GAS_RESERVE, TON_DECIMALS),
    expiresAt: new Date(Date.now() + TON_QUOTE_TTL_MS).toISOString(),
  };
}

function memoBody(memo?: string): Cell | undefined {
  if (!memo) return undefined;
  return beginCell().storeUint(0, 32).storeStringTail(memo).endCell();
}

export interface TonTransferInput {
  recipientIdentifier?: string;
  merchantId?: string;
  amount: string;
  memo?: string;
  senderAddress?: string;
  expectedRecipientAddress?: string;
}

/**
 * Prepare, sign and submit one TON payment.
 *
 * Ordering is security-critical: the ledger row exists first, the signed
 * message hash is persisted before broadcast, and an ambiguous broadcast leaves
 * the row in `review` so it is never silently resubmitted.
 */
export async function submitTonTransfer(
  user: { _id: unknown; privateKey?: string },
  network: TonNetwork,
  input: TonTransferInput,
  idempotencyKey: string,
) {
  const config = getTonConfig(network);
  if (!config.transfersEnabled)
    throw new TonPaymentError('NETWORK_UNAVAILABLE', 'TON transfers are not enabled.', 503);
  if (!IDEMPOTENCY_KEY.test(idempotencyKey))
    throw new TonPaymentError(
      'INVALID_PAYMENT',
      'A stable Idempotency-Key of 16-100 characters is required.',
    );

  const units = parseAmount(input.amount, TON_DECIMALS);
  const memo = sanitizeTonMemo(input.memo);
  const account = await resolveTonAccount(user, network);

  if (input.senderAddress) {
    const sender = parseTonAddress(input.senderAddress, network).raw;
    if (sender !== account.address)
      throw new TonPaymentError(
        'SENDER_MISMATCH',
        'Sender address does not belong to this account.',
        403,
      );
  }

  const recipient = await resolveTonRecipient(network, input);
  if (
    input.expectedRecipientAddress &&
    parseTonAddress(input.expectedRecipientAddress, network).raw !== recipient
  )
    throw new TonPaymentError(
      'RECIPIENT_CHANGED',
      'Recipient changed after approval. Review the payment and confirm again.',
      409,
    );

  await assertCaps(user._id, network, units);

  const fingerprint = tonTransferFingerprint({
    network,
    recipient,
    amountUnits: units.toString(),
    memo,
    merchantId: input.merchantId,
  });

  const existing = await TonTransfer.findOne({ userId: user._id, idempotencyKey });
  if (existing) {
    if (existing.fingerprint !== fingerprint)
      throw new TonPaymentError(
        'PAYMENT_IN_PROGRESS',
        'Idempotency-Key already belongs to a different payment.',
        409,
      );
    return existing;
  }

  let record;
  try {
    record = await TonTransfer.create({
      userId: user._id,
      idempotencyKey,
      fingerprint,
      network,
      sender: account.address,
      recipient,
      token: 'TON',
      amount: formatAmount(units, TON_DECIMALS),
      amountUnits: units.toString(),
      memo,
      merchantId: input.merchantId,
    });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const retry = await TonTransfer.findOne({ userId: user._id, idempotencyKey, fingerprint });
    if (retry) return retry;
    throw new TonPaymentError(
      'PAYMENT_IN_PROGRESS',
      'Another TON payment from this account requires reconciliation.',
      409,
    );
  }

  try {
    if (!user.privateKey) throw new Error('TON signing key material is unavailable');
    const client = getTonClient(network);
    const wallet = WalletContractV4.create({
      workchain: 0,
      publicKey: Buffer.from(account.publicKey, 'hex'),
    });

    const signed = await withTonKey(user.privateKey, String(user._id), async key => {
      const seqno = await getTonSeqno(network, account.address);
      const transfer = await wallet.createTransfer({
        seqno,
        secretKey: key.secretKey,
        sendMode: (SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS) as SendMode,
        timeout: Math.floor(Date.now() / 1000) + 90,
        messages: [
          internal({
            to: Address.parseRaw(recipient),
            value: units,
            bounce: true,
            body: memoBody(memo),
          }),
        ],
      });
      return { transfer, seqno, signedHash: transfer.hash().toString('hex') };
    });

    // Persist the signature footprint before broadcast. A timeout can never
    // create a second payment or switch the signing account.
    record.seqno = signed.seqno;
    record.signedHash = signed.signedHash;
    record.status = 'submitted';
    try {
      await record.save();
    } catch (saveError: any) {
      if (saveError?.code !== 11000) throw saveError;
      record.signedHash = undefined;
      throw new TonPaymentError(
        'PAYMENT_IN_PROGRESS',
        'Another TON payment from this account requires reconciliation.',
        409,
      );
    }

    await client.sendExternalMessage(wallet, signed.transfer);
    record.status = 'pending';
    await record.save();
  } catch (error) {
    const failure = tonPaymentError(error);
    console.warn('TON payment preparation/submission failed', {
      paymentId: String(record._id),
      network,
      code: failure.code,
    });
    // A signed message may already be in flight; never claim failure.
    record.status = record.signedHash ? 'review' : 'failed';
    record.failureCode = record.signedHash ? 'SUBMISSION_UNCERTAIN' : failure.code;
    record.failureReason = record.signedHash
      ? 'Submission outcome requires reconciliation; do not retry with a new payment key.'
      : failure.message;
    await record.save().catch(() => {
      console.warn('TON payment state could not be persisted', {
        paymentId: String(record._id),
      });
    });
  }

  await invalidateUserTransactionHistory(record.userId || user._id);
  return record;
}

/** Match the outgoing message on chain and settle the row once. */
export async function reconcileTonTransfer(record: any) {
  if (!record.signedHash || ['confirmed', 'failed'].includes(record.status)) return record;
  const previousStatus = record.status;
  const created = Math.floor(new Date(record.createdAt).getTime() / 1000) - 120;
  try {
    const client = getTonClient(record.network as TonNetwork);
    const transactions = await client.getTransactions(Address.parseRaw(record.recipient), {
      limit: 20,
    });
    for (const tx of transactions) {
      if (tx.now < created) break;
      for (const message of tx.outMessages.values()) {
        const info = message.info;
        if (info.type !== 'internal' || !info.dest) continue;
        if (info.dest.toRawString() !== record.recipient) continue;
        if (info.value.coins !== BigInt(record.amountUnits)) continue;
        record.status = 'confirmed';
        record.transactionHash = tx.hash().toString('hex');
        record.lt = tx.lt.toString();
        record.actualFeeUnits = tx.totalFees.coins.toString();
        await record.save();
        if (record.status !== previousStatus) await invalidateUserTransactionHistory(record.userId);
        return record;
      }
    }
    // Still pending on chain; keep the row locked for the next cycle.
    await TonTransfer.updateOne(
      { _id: record._id, status: { $in: ['submitted', 'pending', 'review'] } },
      { $set: { updatedAt: new Date() } },
    );
  } catch (error) {
    console.warn(
      `TON reconcile ${record.signedHash}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return record;
}

export function publicTonTransfer(record: any) {
  const config = getTonConfig(record.network);
  return {
    id: String(record._id),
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
      ? formatAmount(BigInt(record.actualFeeUnits), TON_DECIMALS)
      : undefined,
    transactionHash: record.transactionHash,
    explorerUrl: record.transactionHash
      ? `${config.explorer}/tx/${record.transactionHash}`
      : undefined,
    failureReason: record.failureReason,
    failureCode: record.failureCode,
    createdAt: record.createdAt,
  };
}

export type { TonAccountSummary };
