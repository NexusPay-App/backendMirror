import { redis, isRedisConnected } from '../config/redis';

/**
 * In-memory fallback for the same 2-minute snapshot Redis normally holds.
 * Local/dev (and any Redis outage) must not pay the full merge — Alchemy
 * sweep, quote providers, BOT reconcile — on every history poll. Entries
 * mirror the Redis TTL and are dropped by invalidateUserTransactionHistory.
 */
const memCache = new Map<string, { at: number; data: any }>();
const MEM_TTL_MS = 120_000;
const MEM_MAX_ENTRIES = 500;

export function memHistoryCached(key: string): any | null {
  const entry = memCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > MEM_TTL_MS) {
    memCache.delete(key);
    return null;
  }
  return entry.data;
}

export function memHistoryStore(key: string, data: any): void {
  if (memCache.size >= MEM_MAX_ENTRIES) {
    for (const [k, v] of memCache) {
      if (Date.now() - v.at > MEM_TTL_MS) memCache.delete(k);
    }
    if (memCache.size >= MEM_MAX_ENTRIES) memCache.clear();
  }
  memCache.set(key, { at: Date.now(), data });
}

/**
 * Drop every cached /transactions/history page for one owner.
 * BOT payments and legacy escrows share the same list, so a new BotTransfer
 * (or a status change) must expire the 2-minute Redis snapshot immediately.
 */
export async function invalidateUserTransactionHistory(userId: unknown): Promise<void> {
  try {
    if (!userId) return;
    const pattern = `tx_history:${String(userId)}:*`;
    for (const key of [...memCache.keys()]) {
      if (key.startsWith(`tx_history:${String(userId)}:`)) memCache.delete(key);
    }
    // Memory entries are already gone; skipping Redis while it is down avoids
    // the reconnect wait — the mem cache is the fail-open source meanwhile.
    if (!isRedisConnected()) return;
    const keys = await redis.keys(pattern);
    if (keys.length) await redis.del(...keys);
  } catch (error: any) {
    console.error('Failed to invalidate transaction history cache:', error?.message || error);
  }
}
