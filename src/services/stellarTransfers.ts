import { createHash } from 'node:crypto';
import {
  Account,
  Asset,
  Memo,
  Operation,
  StrKey,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { formatAmount, parseAmount } from '../utils/amounts';
import {
  getStellarConfig,
  STELLAR_DECIMALS,
  STELLAR_MEMO_MAX_BYTES,
  STELLAR_QUOTE_TTL_MS,
  type StellarNetwork,
} from '../config/stellar';
import { findChainAsset, type ChainAsset } from '../config/chainAssets';
import { ChainTransfer } from '../models/chainTransfer';
import { User } from '../models/models';
import { ChainPaymentError } from './chainErrors';
import {
  getStellarAssetBalanceUnits,
  getStellarBalanceUnits,
  resolveStellarAccount,
} from './stellarWallet';
import { stellarFetch, StellarRpcError } from './stellarRpc';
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
        'stellar',
        value.network,
        value.recipient,
        value.token,
        value.amountUnits,
        value.memo || '',
      ]),
    )
    .digest('hex');
}

/** Resolve a Stellar address, phone number or email to a recipient address. */
export async function resolveStellarRecipient(
  network: StellarNetwork,
  input: { recipientIdentifier?: string },
): Promise<string> {
  const identifier = input.recipientIdentifier?.trim();
  if (!identifier) throw new ChainPaymentError('INVALID_ADDRESS', 'Recipient is required.');

  if (StrKey.isValidEd25519PublicKey(identifier)) return identifier;
  if (/^0x/i.test(identifier) || /^[GMS][A-Z2-7]{55}$/.test(identifier))
    throw new ChainPaymentError('INVALID_ADDRESS', 'That Stellar address is not valid.');
  if (identifier.length > 56 && !identifier.includes('@') && !/^\+?\d/.test(identifier))
    throw new ChainPaymentError('INVALID_ADDRESS', 'That Stellar address is not valid.');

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
  return (await resolveStellarAccount(recipientUser, network)).address;
}

function resolveAsset(network: StellarNetwork, symbol?: string): ChainAsset {
  const asset = findChainAsset('stellar', network, symbol);
  if (!asset)
    throw new ChainPaymentError(
      'UNSUPPORTED_ASSET',
      `${(symbol || '').toUpperCase() || 'That asset'} is not supported on Stellar ${network}.`,
      400,
    );
  return asset;
}

/** A token payment needs the recipient to hold the matching trustline. */
async function assertCanReceive(
  config: ReturnType<typeof getStellarConfig>,
  recipient: string,
  asset: ChainAsset,
) {
  if (asset.kind === 'native') return;
  const missing = () =>
    new ChainPaymentError(
      'RECIPIENT_MISSING_TRUSTLINE',
      `The recipient cannot receive ${asset.symbol} yet: they need a Stellar trustline for it.`,
      400,
    );
  let balances: any[] = [];
  try {
    const { data } = await stellarFetch(config, `/accounts/${encodeURIComponent(recipient)}`);
    balances = data?.balances || [];
  } catch (error) {
    if (error instanceof StellarRpcError && error.status === 404) throw missing();
    throw error;
  }
  const holds = balances.some(
    line =>
      line.asset_type !== 'native' &&
      line.asset_code === asset.code &&
      line.asset_issuer === asset.issuer,
  );
  if (!holds) throw missing();
}

async function assertCaps(
  userId: unknown,
  network: StellarNetwork,
  units: bigint,
  asset: ChainAsset,
) {
  const config = getStellarConfig(network);
  const native = asset.kind === 'native';
  const key = asset.symbol.replace(/[^A-Z0-9]/g, '');
  const minUnits = native ? config.minSendUnits : 1n;
  const maxUnits = native
    ? config.maxSendUnits
    : parseAmount(process.env[`STELLAR_MAX_SEND_${key}`] || '1000', asset.decimals);
  if (units < minUnits)
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      `The minimum Stellar ${asset.symbol} payment is ${formatAmount(minUnits, asset.decimals)}.`,
    );
  if (units > maxUnits)
    throw new ChainPaymentError(
      'CAP_EXCEEDED',
      `This amount exceeds the per-payment ${asset.symbol} limit.`,
    );
}

export async function quoteStellarTransfer(
  user: { _id: unknown; privateKey?: string },
  network: StellarNetwork,
  input: { recipientIdentifier: string; amount: string; asset?: string },
) {
  const config = getStellarConfig(network);
  if (!config.transfersEnabled)
    throw new ChainPaymentError('NETWORK_UNAVAILABLE', 'Stellar transfers are not enabled.', 503);

  const asset = resolveAsset(network, input.asset);
  const units = parseAmount(input.amount, asset.decimals);
  const account = await resolveStellarAccount(user, network);
  const recipient = await resolveStellarRecipient(network, input);
  if (recipient === account.address)
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      'You cannot send to the same Stellar wallet.',
    );
  await assertCanReceive(config, recipient, asset);
  await assertCaps(user._id, network, units, asset);

  const balance =
    asset.kind === 'native'
      ? await getStellarBalanceUnits(config, account.address)
      : await getStellarAssetBalanceUnits(config, account.address, asset);
  const reserved =
    asset.kind === 'native' ? units + config.feeUnits + config.reserveUnits : units;
  if (balance < reserved)
    throw new ChainPaymentError(
      'INSUFFICIENT_BALANCE',
      asset.kind === 'native'
        ? 'Your Stellar balance does not cover this amount, the fee and the 1 XLM account reserve.'
        : `Your ${asset.symbol} balance does not cover this amount.`,
    );
  if (asset.kind !== 'native') {
    const xlm = await getStellarBalanceUnits(config, account.address);
    if (xlm < config.feeUnits)
      throw new ChainPaymentError(
        'INSUFFICIENT_BALANCE',
        'Keep a little XLM in this account to pay the Stellar network fee.',
      );
  }

  return {
    recipient,
    amount: formatAmount(units, asset.decimals),
    tokenSymbol: asset.symbol,
    feeCurrency: 'XLM',
    maxNetworkFee: formatAmount(config.feeUnits, STELLAR_DECIMALS),
    totalDebit: formatAmount(reserved, asset.decimals),
    expiresAt: new Date(Date.now() + STELLAR_QUOTE_TTL_MS).toISOString(),
  };
}

export interface ChainTransferInput {
  recipientIdentifier?: string;
  amount: string;
  asset?: string;
  memo?: string;
  senderAddress?: string;
  expectedRecipientAddress?: string;
}

function sanitizeMemo(memo?: string): string | undefined {
  if (!memo) return undefined;
  const clean = memo.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!clean) return undefined;
  if (Buffer.byteLength(clean, 'utf8') > STELLAR_MEMO_MAX_BYTES)
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      `A Stellar memo can hold at most ${STELLAR_MEMO_MAX_BYTES} bytes.`,
    );
  return clean;
}

/**
 * Sign and submit one Stellar payment. The ledger row and the transaction hash
 * exist before broadcast, so an ambiguous submit is never retried blindly.
 */
export async function submitStellarTransfer(
  user: { _id: unknown; privateKey?: string },
  network: StellarNetwork,
  input: ChainTransferInput,
  idempotencyKey: string,
) {
  const config = getStellarConfig(network);
  if (!config.transfersEnabled)
    throw new ChainPaymentError('NETWORK_UNAVAILABLE', 'Stellar transfers are not enabled.', 503);
  if (!IDEMPOTENCY_KEY.test(idempotencyKey))
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      'A stable Idempotency-Key of 16-100 characters is required.',
    );

  const asset = resolveAsset(network, input.asset);
  const units = parseAmount(input.amount, asset.decimals);
  const memo = sanitizeMemo(input.memo);
  const account = await resolveStellarAccount(user, network);

  if (input.senderAddress && input.senderAddress !== account.address)
    throw new ChainPaymentError(
      'SENDER_MISMATCH',
      'Sender address does not belong to this account.',
      403,
    );

  const recipient = await resolveStellarRecipient(network, input);
  if (recipient === account.address)
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      'You cannot send to the same Stellar wallet.',
    );
  if (input.expectedRecipientAddress && input.expectedRecipientAddress !== recipient)
    throw new ChainPaymentError(
      'RECIPIENT_CHANGED',
      'Recipient changed after approval. Review the payment and confirm again.',
      409,
    );

  await assertCanReceive(config, recipient, asset);
  await assertCaps(user._id, network, units, asset);

  const print = fingerprint({
    network,
    recipient,
    token: asset.symbol,
    amountUnits: units.toString(),
    memo,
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
      chain: 'stellar',
      network,
      sender: account.address,
      recipient,
      token: asset.symbol,
      amount: formatAmount(units, asset.decimals),
      amountUnits: units.toString(),
      memo,
    });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const retry = await ChainTransfer.findOne({ userId: user._id, idempotencyKey, fingerprint: print });
    if (retry) return retry;
    throw new ChainPaymentError(
      'PAYMENT_IN_PROGRESS',
      'Another Stellar payment from this account requires reconciliation.',
      409,
    );
  }

  try {
    if (!user.privateKey) throw new Error('Stellar signing key material is unavailable');
    if (asset.kind !== 'native') {
      const xlm = await getStellarBalanceUnits(config, account.address);
      if (xlm < config.feeUnits)
        throw new ChainPaymentError(
          'INSUFFICIENT_BALANCE',
          'Keep a little XLM in this account to pay the Stellar network fee.',
        );
    }
    const { data: source } = await stellarFetch(
      config,
      `/accounts/${encodeURIComponent(account.address)}`,
    );
    // A payment op to an account that does not exist yet is rejected by the
    // ledger. Native transfers to a fresh destination (a new gift escrow, a
    // first-time wallet) must create the account instead; the created
    // balance is exactly the payment amount.
    let recipientExists = true;
    if (asset.kind === 'native') {
      try {
        await stellarFetch(config, `/accounts/${encodeURIComponent(recipient)}`);
      } catch (error) {
        if (error instanceof StellarRpcError && error.status === 404) recipientExists = false;
        else throw error;
      }
    }
    if (!recipientExists && units < config.reserveUnits)
      throw new ChainPaymentError(
        'INVALID_PAYMENT',
        `The recipient account does not exist yet; creating it needs at least ${formatAmount(config.reserveUnits, STELLAR_DECIMALS)} XLM.`,
      );
    const operation =
      asset.kind === 'native' && !recipientExists
        ? Operation.createAccount({
            destination: recipient,
            startingBalance: formatAmount(units, asset.decimals),
          })
        : Operation.payment({
            destination: recipient,
            asset:
              asset.kind === 'native'
                ? Asset.native()
                : new Asset(asset.code!, asset.issuer!),
            amount: formatAmount(units, asset.decimals),
          });
    const builder = new TransactionBuilder(new Account(account.address, source.sequence), {
      fee: config.feeUnits.toString(),
      networkPassphrase: config.passphrase,
    })
      .addOperation(operation)
      .setTimeout(60);
    if (memo) builder.addMemo(Memo.text(memo));
    const transaction = builder.build();
    const signedHash = transaction.hash().toString('hex');

    await withWalletKey(user.privateKey, String(user._id), key => {
      transaction.addSignature(account.address, key.sign(transaction.hash()).toString('base64'));
    });

    record.signedHash = signedHash;
    record.status = 'submitted';
    try {
      await record.save();
    } catch (saveError: any) {
      if (saveError?.code !== 11000) throw saveError;
      record.signedHash = undefined;
      throw new ChainPaymentError(
        'PAYMENT_IN_PROGRESS',
        'Another Stellar payment from this account requires reconciliation.',
        409,
      );
    }

    const { data: submitted } = await stellarFetch(config, '/transactions', {
      method: 'POST',
      body: new URLSearchParams({ tx: transaction.toXDR() }).toString(),
      contentType: 'application/x-www-form-urlencoded',
    });
    record.status = 'pending';
    record.transactionHash = submitted?.hash || signedHash;
    record.ledger = submitted?.ledger ? String(submitted.ledger) : undefined;
    await record.save();
  } catch (error) {
    const failure =
      error instanceof ChainPaymentError
        ? error
        : new ChainPaymentError(
            'CHAIN_UNAVAILABLE',
            'The Stellar network could not prepare this payment. No new payment was submitted.',
            503,
          );
    console.warn('Stellar payment preparation/submission failed', {
      paymentId: String(record._id),
      network,
      code: failure.code,
      reason: error instanceof Error ? error.message : String(error),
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

/** Settle an in-flight Stellar row from Horizon, once. */
export async function reconcileStellarTransfer(record: any) {
  if (!record.signedHash || ['confirmed', 'failed'].includes(record.status)) return record;
  const previousStatus = record.status;
  try {
    const { data } = await stellarFetch(
      getStellarConfig(record.network as StellarNetwork),
      `/transactions/${record.signedHash}`,
    );
    record.status = data.successful ? 'confirmed' : 'failed';
    record.transactionHash = data.hash || record.signedHash;
    record.ledger = data.ledger ? String(data.ledger) : record.ledger;
    record.actualFeeUnits = data.fee_charged ? String(data.fee_charged) : record.actualFeeUnits;
    if (!data.successful) {
      record.failureCode = 'TX_FAILED';
      record.failureReason = 'The Stellar network rejected this payment.';
    }
    await record.save();
    if (record.status !== previousStatus) {
      await invalidateUserTransactionHistory(record.userId);
      if (record.status === 'confirmed') void sendChainTransferReceipt(record);
    }
  } catch (error) {
    if (!(error instanceof StellarRpcError) || error.status !== 404)
      console.warn(
        `Stellar reconcile ${record.signedHash}: ${error instanceof Error ? error.message : String(error)}`,
      );
  }
  return record;
}

export function publicStellarTransfer(record: any) {
  const config = getStellarConfig(record.network);
  return {
    id: String(record._id),
    chain: 'stellar' as const,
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
      ? formatAmount(BigInt(record.actualFeeUnits), STELLAR_DECIMALS)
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
