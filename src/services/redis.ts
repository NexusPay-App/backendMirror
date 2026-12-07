import { ensureRedisReady, redis, isRedisConnected } from '../config/redis';
import { logger } from '../config/logger';

// Share one lazy ioredis connection with queues, rates and payment services.
/**
 * Single shared connection path. Returns the client only once it is ready;
 * a closed client is reconnected (or replaced) once, then the error surfaces.
 */
export async function initRedisClient(): Promise<typeof redis> {
    const client = await ensureRedisReady();
    if (client.status !== 'ready') {
        throw new Error(`Redis connection is not ready (status: ${client.status})`);
    }
    return redis;
}
export const getRedisClient = initRedisClient;

/** Optional cache read. Never throws: a miss is always safe. */
export async function readCache(key: string): Promise<string | null> {
    try {
        // Optional cache: while Redis is disconnected a miss costs 0ms instead
        // of the reconnect wait. Required paths (OTP, locks, queue) still go
        // through writeRequired → ensureRedisReady() and establish the link.
        if (!isRedisConnected()) return null;
        const client = await getRedisClient();
        return await client.get(key);
    } catch {
        return null;
    }
}

/** Optional cache write. Never throws; returns false when Redis is unavailable. */
export async function writeCache(key: string, ttlSeconds: number, value: string): Promise<boolean> {
    try {
        if (!isRedisConnected()) {
            logger.warn('Optional Redis cache write skipped: connection not ready');
            return false;
        }
        const client = await getRedisClient();
        await client.setex(key, ttlSeconds, value);
        return true;
    } catch (error) {
        logger.warn(`Optional Redis cache write skipped: ${error instanceof Error ? error.message : 'Unknown error'}`);
        return false;
    }
}

/**
 * Required write (OTP, locks, queue index). Uses the shared reconnect path and
 * rejects when Redis is still unreachable instead of failing open silently.
 */
export async function writeRequired(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const client = await getRedisClient();
    if (ttlSeconds === undefined) {
        await client.set(key, value);
    } else {
        await client.set(key, value, 'EX', ttlSeconds);
    }
}

export async function addToTransactionQueue(transactionId: string, priority: 'high' | 'normal' | 'low' = 'normal'): Promise<boolean> {
    // Required queue write: a dropped entry would silently never execute.
    const client = await getRedisClient();
    await client.rpush(`transaction:queue:${priority}`, transactionId);
    logger.info({ transactionId, priority }, 'Transaction queued');
    return true;
}
export async function getNextTransaction(): Promise<string | null> {
    const client = await getRedisClient();
    for (const queue of ['transaction:queue:high', 'transaction:queue:normal', 'transaction:queue:low']) {
        const transactionId = await client.lpop(queue);
        if (transactionId) return transactionId;
    }
    return null;
}
export async function closeRedisConnection(): Promise<void> {
    if (redis.status === 'ready') await redis.quit();
    else redis.disconnect();
}
