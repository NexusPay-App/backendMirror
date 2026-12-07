import { ChainTransfer } from '../models/chainTransfer';
import { BotTransfer } from '../models/botTransfer';
import { User } from '../models/models';
import { getStellarConfig } from '../config/stellar';
import { getSolanaConfig } from '../config/solana';
import { getBotConfig } from '../config/botchain';
import { formatAmount } from '../utils/amounts';
import { sendTransactionReceiptEmail } from './notificationEmails';

/**
 * Confirmed-transfer receipts. The claim flag on each ledger row makes the
 * send idempotent: a status endpoint and a background reconciler can both see
 * the same confirmation without emailing the user twice.
 */
async function ownerEmail(userId: unknown) {
  const user = await User.findById(userId).select('email name').lean();
  return user?.email ? { email: user.email, name: user.name } : null;
}

export async function sendChainTransferReceipt(record: any): Promise<void> {
  try {
    if (!record?.transactionHash || record.direction === 'incoming') return;
    const claimed = await ChainTransfer.findOneAndUpdate(
      { _id: record._id, receiptEmailSentAt: { $exists: false } },
      { $set: { receiptEmailSentAt: new Date() } },
    );
    if (!claimed) return;
    const owner = await ownerEmail(record.userId);
    if (!owner) return;

    let network: string;
    let explorerUrl: string | undefined;
    let networkFee: string | undefined;
    if (record.chain === 'stellar') {
      const config = getStellarConfig(record.network);
      network = config.name;
      explorerUrl = `${config.explorer}/tx/${record.transactionHash}`;
      networkFee = record.actualFeeUnits
        ? `${formatAmount(BigInt(record.actualFeeUnits), 7)} XLM`
        : undefined;
    } else {
      const config = getSolanaConfig(record.network);
      network = config.name;
      explorerUrl = `${config.explorer}/tx/${record.transactionHash}${config.cluster}`;
      networkFee = record.actualFeeUnits
        ? `${formatAmount(BigInt(record.actualFeeUnits), 9)} SOL`
        : undefined;
    }

    await sendTransactionReceiptEmail({
      to: owner.email,
      name: owner.name,
      amount: record.amount,
      tokenSymbol: record.token,
      network,
      recipient: record.recipient,
      transactionHash: record.transactionHash,
      explorerUrl,
      networkFee,
      reference: record.memo || String(record._id),
      date: record.updatedAt || record.createdAt,
    });
  } catch (error) {
    console.warn(
      'Chain receipt email failed',
      error instanceof Error ? error.name : 'Error',
    );
  }
}

export async function sendBotTransferReceipt(record: any): Promise<void> {
  try {
    if (!record?.transactionHash || record.direction === 'incoming') return;
    const claimed = await BotTransfer.findOneAndUpdate(
      { _id: record._id, receiptEmailSentAt: { $exists: false } },
      { $set: { receiptEmailSentAt: new Date() } },
    );
    if (!claimed) return;
    const owner = await ownerEmail(record.userId);
    if (!owner) return;

    const config = getBotConfig(record.network);
    await sendTransactionReceiptEmail({
      to: owner.email,
      name: owner.name,
      amount: record.amount,
      tokenSymbol: record.token,
      network: config.name,
      recipient: record.recipient,
      transactionHash: record.transactionHash,
      explorerUrl: `${config.explorer}/tx/${record.transactionHash}`,
      networkFee: record.actualFeeUnits
        ? `${formatAmount(BigInt(record.actualFeeUnits), 18)} BOT`
        : undefined,
      reference: String(record._id),
      date: record.updatedAt || record.createdAt,
    });
  } catch (error) {
    console.warn(
      'BOT receipt email failed',
      error instanceof Error ? error.name : 'Error',
    );
  }
}
