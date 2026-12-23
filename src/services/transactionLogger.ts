import pino from 'pino';

// Configure logger
const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: {
    target: 'pino-pretty'
  }
});

// Define transaction types
export enum TransactionType {
  PLATFORM_TO_USER = 'platform_to_user',
  USER_TO_PLATFORM = 'user_to_platform',
  USER_TO_EXTERNAL = 'user_to_external',
  EXTERNAL_TO_USER = 'external_to_user',
  MPESA_TO_ESCROW = 'mpesa_to_escrow',
  ESCROW_TO_USER = 'escrow_to_user'
}

/**
 * Interface for transaction log entries
 */
export interface TransactionLogEntry {
  type: TransactionType | string;
  txId?: string;
  txHash?: string;
  status: string;
  fromAddress?: string;
  toAddress?: string;
  amount?: number;
  tokenType?: string;
  chainName?: string;
  executionTimeMs?: number;
  error?: string;
  escrowId?: string;
  userId?: string;
  mpesaReceiptNumber?: string;
  metadata?: Record<string, any>;
}

/**
 * Interface for transaction log with recovery fields
 */
export interface TransactionLogWithRecovery extends TransactionLogEntry {
  _id: string;
  createdAt: Date;
  recoveryAttempted?: boolean;
  recoveryTimestamp?: Date;
}

/**
 * Record a transaction in the transaction log
 * @param transaction The transaction details to record
 */
export async function recordTransaction(transaction: TransactionLogEntry): Promise<void> {
  try {
    // For now, just log the transaction to console
    logger.info({
      ...transaction,
      createdAt: new Date()
    }, '[Transaction Logger] Recording transaction:');
    
    // In a real implementation, this would store to a database
    // For example:
    // const log = new TransactionLogModel({
    //   ...transaction,
    //   createdAt: new Date()
    // });
    // await log.save();
  } catch (error) {
    logger.error({ err: error }, 'Failed to record transaction:');
  }
}



/**
 * Get failed transactions for recovery
 * @param limit Maximum number of transactions to return
 * @returns Array of failed transactions
 */
export async function getFailedTransactions(limit: number = 50): Promise<TransactionLogWithRecovery[]> {
  try {
    // In a real implementation, this would query from a database
    // For mock purposes, we'll return an empty array
    logger.info(`Getting up to ${limit} failed transactions for recovery`);
    
    // Mock implementation - would be replaced with actual DB query in production
    // For example:
    /*
    return await TransactionLogModel.find({
      status: 'failed',
      recoveryAttempted: { $ne: true },
      createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
    }).limit(limit).sort({ createdAt: -1 });
    */
    
    return [];
  } catch (error) {
    logger.error({ err: error }, 'Error getting failed transactions:');
    return [];
  }
}

/**
 * Mark a transaction as having been attempted for recovery
 * @param transactionId The ID of the transaction to mark
 */
export async function markRecoveryAttempted(transactionId: string): Promise<void> {
  try {
    logger.info(`Marking transaction ${transactionId} as recovery attempted`);
    
    // In a real implementation, this would update a database record
    // For example:
    /*
    await TransactionLogModel.findByIdAndUpdate(
      transactionId,
      {
        recoveryAttempted: true,
        recoveryTimestamp: new Date()
      }
    );
    */
  } catch (error) {
    logger.error({ err: error }, `Error marking recovery attempted for transaction ${transactionId}:`);
  }
} 