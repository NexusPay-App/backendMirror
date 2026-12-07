import Redis from 'ioredis';

// How long a command waits for an in-progress reconnect before giving up.
const RECONNECT_TIMEOUT_MS = 2000;

let redisConnected = false;
let redisErrorLogged = false;

function createClient(): Redis {
    const client = new Redis(process.env.REDIS_URL || `redis://${process.env.REDIS_HOST || "localhost"}:${process.env.REDIS_PORT || "6379"}`, {
        ...(process.env.REDIS_URL ? {} : { password: process.env.REDIS_PASSWORD }),
        db: parseInt(process.env.REDIS_DB || '0'),
        maxRetriesPerRequest: 3,
        retryStrategy: (times) => {
            // Stop retrying after 3 attempts to prevent spam. The client then
            // ends for good; ensureRedisReady() replaces it on the next command.
            if (times > 3) {
                return null;
            }
            const delay = Math.min(times * 50, 2000);
            return delay;
        },
        lazyConnect: true, // Don't connect immediately
    });

    client.on('connect', () => {
        if (!redisConnected) {
            console.log('✅ Connected to Redis');
            redisConnected = true;
            redisErrorLogged = false;
        }
    });

    client.on('error', (err: Error) => {
        if (!redisErrorLogged) {
            console.error('❌ Redis connection error:', err.message);
            console.warn('Redis-dependent operations are unavailable');
            redisErrorLogged = true;
        }
        redisConnected = false;
    });

    client.on('end', () => {
        redisConnected = false;
    });

    client.on('reconnecting', () => {
        // Silently handle reconnection attempts
    });

    client.on('close', () => {
        redisConnected = false;
    });

    return client;
}

// The one shared connection. Created lazily; replaced only after a permanent end.
let client = createClient();
let pendingConnection: Promise<Redis> | undefined;

function waitForReady(instance: Redis): Promise<Redis> {
    if (instance.status === 'ready') return Promise.resolve(instance);

    return new Promise<Redis>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>;
        const cleanup = () => {
            clearTimeout(timer);
            instance.removeListener('ready', onReady);
            instance.removeListener('end', onEnd);
        };
        const onReady = () => {
            cleanup();
            resolve(instance);
        };
        const onEnd = () => {
            cleanup();
            reject(new Error('Redis connection is closed'));
        };
        timer = setTimeout(() => {
            cleanup();
            reject(new Error('Redis connection timed out'));
        }, RECONNECT_TIMEOUT_MS);
        instance.once('ready', onReady);
        instance.once('end', onEnd);
    });
}

async function connectOnce(instance: Redis): Promise<Redis> {
    if (instance.status === 'wait' || instance.status === 'close') {
        try {
            await instance.connect();
        } catch {
            // Fall through: the status check below decides whether to surface it.
        }
    }
    if (instance.status === 'end' || instance.status === 'close') {
        throw new Error('Redis connection is not available');
    }
    return waitForReady(instance);
}

/**
 * Single shared connection path. Returns the live client, reconnecting a
 * closed/idle socket once, or replacing a client that ended permanently.
 * Rejects when Redis still cannot be reached so callers can decide whether
 * the operation is optional.
 */
export async function ensureRedisReady(): Promise<Redis> {
    if (client.status === 'ready') return client;

    if (!pendingConnection) {
        pendingConnection = (async () => {
            if (client.status === 'end') {
                // retryStrategy gave up: the socket is dead and cannot be reused.
                client = createClient();
            }
            try {
                return await connectOnce(client);
            } catch {
                // One clean retry on a fresh client; after this the error surfaces.
                client = createClient();
                return connectOnce(client);
            }
        })().finally(() => {
            pendingConnection = undefined;
        });
    }

    return pendingConnection;
}

// Connection lifecycle members run on the raw client; everything else is a
// command and goes through ensureRedisReady() so a closed socket self-heals.
const RAW_MEMBERS = new Set<PropertyKey>([
    'connect', 'disconnect', 'quit', 'duplicate', 'defineCommand',
    'on', 'once', 'off', 'removeListener', 'removeAllListeners', 'emit',
    'pipeline', 'multi', 'status',
]);

export const redis = new Proxy({} as Redis, {
    get(_target, prop) {
        const instance = client;
        if (prop === 'status') return instance.status;

        const value = Reflect.get(instance as object, prop, instance);
        if (typeof value !== 'function') return value;
        if (RAW_MEMBERS.has(prop)) return value.bind(instance);

        return (...args: unknown[]) =>
            ensureRedisReady().then((ready) => {
                const command = Reflect.get(ready as object, prop, ready) as (...a: unknown[]) => unknown;
                return command.apply(ready, args);
            });
    },
}) as Redis;

// Export connection status checker
export const isRedisConnected = () => redisConnected;
