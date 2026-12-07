import { 
  processTransactionQueue, 
  scheduleQueueProcessing, 
  processScheduledRetries,
  clearFailedTransactionsAndRestart
} from './platformWallet';
import { recoverFailedTransactions, scheduleRecoveryScans } from './transactionRecovery';
import { getTransactionMetrics } from './transactionLogger';
import pino from 'pino';
import { Redis } from 'ioredis';
import config from '../config/env';

// Configure logger
const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: {
    target: 'pino-pretty'
  }
});

// Connect to Redis for monitoring
import { redis, isRedisConnected } from '../config/redis';

// Track interval IDs so they can be cleared if needed
const intervals: NodeJS.Timeout[] = [];

/**
 * Start all scheduled tasks
 */
export const startSchedulers = async () => {
  logger.info('Starting schedulers...');
  
  // Clear any failed transactions from previous runs
  try {
    await clearFailedTransactionsAndRestart();
  } catch (error) {
    logger.error({ err: error }, 'Error clearing failed transactions on startup:');
  }
  
  // Process transaction queue immediately
  try {
    await processTransactionQueue();
  } catch (error) {
    logger.error({ err: error }, 'Error processing transaction queue on startup:');
  }
  
  // Schedule transaction queue processing with optimized setup
  const queueTimers = scheduleQueueProcessing(30 * 1000); // 30 seconds
  queueTimers.forEach((timer: NodeJS.Timeout) => intervals.push(timer as NodeJS.Timeout));
  logger.info('Transaction queue processor scheduled (every 30 seconds)');
  
  // Also schedule explicit retry processing for resilience
  const retryInterval = setInterval(async () => {
    try {
      await processScheduledRetries();
    } catch (error) {
      logger.error({ err: error }, 'Error processing scheduled retries:');
    }
  }, 15 * 1000); // 15 seconds
  intervals.push(retryInterval);
  
  // Schedule transaction recovery every 5 minutes
  const recoveryInterval = scheduleRecoveryScans(5 * 60 * 1000); // 5 minutes
  intervals.push(recoveryInterval);
  logger.info('Transaction recovery scheduler started (every 5 minutes)');
  
  // Removed automatic MPESA retry scheduler
  logger.info('MPESA transactions will require manual claiming');

  // Tokenized stocks: poll the issuer for pending corporate actions and recheck
  // orders that never settled. Both are best-effort and must not stop startup.
  try {
    const { pollCorporateActions } = await import('../stocks/corporateActions.js');
    const { reconcileStaleStockOrders } = await import('../stocks/stockOrders.js');
    const corporateActionInterval = setInterval(async () => {
      try {
        await pollCorporateActions();
      } catch (error) {
        logger.error({ err: error }, 'Error polling stock corporate actions:');
      }
    }, 60 * 60 * 1000);
    intervals.push(corporateActionInterval);
    void pollCorporateActions().catch((error: any) =>
      logger.error({ err: error }, 'Initial stock corporate action poll failed:'),
    );
    const reconcileInterval = setInterval(async () => {
      try {
        await reconcileStaleStockOrders({ olderThanMs: 24 * 60 * 60 * 1000 });
      } catch (error) {
        logger.error({ err: error }, 'Error reconciling stale stock orders:');
      }
    }, 5 * 60 * 1000);
    intervals.push(reconcileInterval);
  } catch (error) {
    logger.error({ err: error }, 'Error starting stock schedulers:');
  }
};

/**
 * Stop all schedulers
 */
export const stopSchedulers = () => {
  intervals.forEach(interval => clearInterval(interval));
  intervals.length = 0;
  logger.info('All schedulers stopped');
};

/**
 * Run an immediate retry of all failed transactions 
 * Useful for manual invocation or testing
 */
export const runImmediateRetry = async () => {
  logger.info('Running immediate retry of failed transactions');
  
  try {
    // Process scheduled retries first
    await processScheduledRetries();
    
    // Process main transaction queue
    await processTransactionQueue();
    
    // Recover failed transactions
    await recoverFailedTransactions();
    
    logger.info('Immediate retry completed');
  } catch (error) {
    logger.error({ err: error }, 'Error in immediate retry:');
  }
}; 