import { BotTransfer } from '../models/botTransfer';
import { MpesaCallback } from '../models/mpesaCallback';
import { reconcileBotTransfer } from './botchainTransfers';
import { scanBotDeposits } from './botchainDeposits';
import { deliverBotDepositNotifications } from './botDepositNotifications';
import { botCapabilities } from '../config/botchain';
import { tonCapabilities } from '../config/ton';
import { scanTonDeposits } from './tonDeposits';
import { reconcileTonTransfer } from './tonTransfers';
import { TonTransfer } from '../models/tonTransfer';
import { ChainTransfer } from '../models/chainTransfer';
import { reconcileStellarTransfer } from './stellarTransfers';
import { reconcileSolanaTransfer } from './solanaTransfers';
import { reconcileStockOrder } from '../stocks/stockOrders';
import { StockOrder } from '../stocks/stockOrder';
import { stocksEnabled } from '../stocks/solanaAssets.config';
import { processPaymentInbox } from './paymentInbox';
import { mpesaSTKPushWebhook, mpesaB2CWebhook, mpesaB2BWebhook, mpesaQueueWebhook, stkPushCallback } from '../controllers/mpesaController';
export function startBotDepositIndexing() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; running = true;
    try {
      for (const capability of botCapabilities()) {
        if (!capability.enabled || !capability.deposits) continue;
        await scanBotDeposits(capability.id as 'botchain' | 'botchain-testnet');
      }
      await deliverBotDepositNotifications();
      if (process.env.TON_ENABLED === 'true' && tonCapabilities().some(network => network.enabled && network.deposits)) await scanTonDeposits();
    } catch (error) { console.error('BOT deposit indexing cycle failed; cursors retained', error instanceof Error ? error.message : error); } finally { running = false; }
  }, 30000);
  return timer;
}
export function startPaymentReconciliation() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; running = true;
    try {
      const records = await BotTransfer.find({ status: { $in: ['pending', 'submitted', 'review'] }, userOpHash: { $exists: true } }).sort({ updatedAt: 1 }).limit(50);
      for (const record of records) await reconcileBotTransfer(record);
      // Stellar/Solana confirm server-side even when the sender closed the
      // payment screen, so history, balances and receipts settle without them.
      const chainRecords = await ChainTransfer.find({ status: { $in: ['submitted', 'pending', 'review'] }, signedHash: { $exists: true } }).sort({ updatedAt: 1 }).limit(20);
      for (const record of chainRecords) {
        if (record.chain === 'stellar') await reconcileStellarTransfer(record);
        else await reconcileSolanaTransfer(record);
      }
      if (process.env.TON_ENABLED === 'true') {
        const tonRecords = await TonTransfer.find({ status: { $in: ['submitted', 'pending', 'review'] }, signedHash: { $exists: true } }).sort({ updatedAt: 1 }).limit(50);
        for (const record of tonRecords) await reconcileTonTransfer(record);
      }
      if (stocksEnabled()) {
        const stockRecords = await StockOrder.find({ status: { $in: ['submitted', 'pending', 'review'] }, signedHash: { $exists: true } }).sort({ updatedAt: 1 }).limit(50);
        for (const record of stockRecords) await reconcileStockOrder(record);
      }
      await processMpesaCallbacks();
    } catch { console.error('Payment reconciliation cycle failed; pending records retained'); } finally { running = false; }
  }, 5000);
  return timer;
}

export async function processMpesaCallbacks() {
  if (process.env.ENABLE_MPESA !== 'true' || process.env.MPESA_SETTLEMENT_READY !== 'true') return;
  await MpesaCallback.updateMany({ status: 'processing', claimedAt: { $lt: new Date(Date.now() - 10 * 60 * 1000) } }, { $set: { status: 'review' } });
  await processPaymentInbox({ 'stk-callback': mpesaSTKPushWebhook, 'b2c-callback': mpesaB2CWebhook, 'b2b-callback': mpesaB2BWebhook, 'queue-timeout': mpesaQueueWebhook, callback: stkPushCallback });
}
