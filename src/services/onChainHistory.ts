/**
 * On-chain transfer history for a user's smart-account address.
 *
 * Escrow rows only record app-initiated sends. Funds that arrive (or leave)
 * outside the app — a direct ETH top-up, a token airdrop, a transfer sent
 * from another wallet — never hit Escrow, so the history screen used to omit
 * them. This module indexes recent activity via Alchemy's asset-transfer API
 * and maps it into the same enhanced shape as `mapBotTransaction`.
 *
 * Alchemy replaced the per-chain explorer V1 endpoints (arbiscan/basescan/
 * etherscan V1 now return a deprecation error), so this is the single source
 * for external activity. `internal` traces (smart-account native sends) are
 * unavailable on Arbitrum — app-initiated sends still appear via Escrow.
 *
 * Fail-open: RPC outages must never blank the history list — callers receive
 * an empty array and the Escrow/BOT rows still render.
 */

import config from '../config/env';

export interface OnChainTransfer {
  chain: string;
  txHash: string;
  direction: 'incoming' | 'outgoing';
  tokenSymbol: string;
  amount: number;
  createdAt: Date;
  fromAddress: string;
  toAddress: string;
  /** ERC-20 contract address; null for native transfers. */
  contractAddress: string | null;
  /** 'native' | 'erc20' */
  kind: 'native' | 'erc20';
}

interface AlchemyChain {
  chain: string;
  host: string;
}

/** Primary user-funded chains — the ones the send form exposes. */
const ALCHEMY_CHAINS: AlchemyChain[] = [
  { chain: 'arbitrum', host: 'arb-mainnet' },
  { chain: 'base', host: 'base-mainnet' },
  { chain: 'ethereum', host: 'eth-mainnet' },
  { chain: 'arc', host: 'arc-mainnet' },
];

const TRANSFER_LIMIT = 50;
const FETCH_TIMEOUT_MS = 8000;
const BLOCK_TS_CHUNK = 20;
const BLOCK_TS_CACHE_MAX = 4000;

/** `${host}:${blockNum}` → unix seconds. Shared across history refreshes. */
const blockTimestampCache = new Map<string, number>();

function alchemyUrl(host: string): string | null {
  const key = config.ALCHEMY_API_KEY?.trim();
  if (!key) return null;
  return `https://${host}.g.alchemy.com/v2/${encodeURIComponent(key)}`;
}

async function alchemyRpc(host: string, method: string, params: unknown): Promise<any> {
  const url = alchemyUrl(host);
  if (!url) throw new Error('ALCHEMY_API_KEY is not configured');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`alchemy http ${response.status}`);
  const body = (await response.json().catch(() => null)) as
    | { result?: unknown; error?: { message?: string } }
    | null;
  if (!body) throw new Error('alchemy empty response');
  if (body.error) throw new Error(body.error.message || 'alchemy error');
  return body.result;
}

/** Fail-soft single asset-transfer query; returns [] on any error. */
async function getAssetTransfers(
  host: string,
  params: Record<string, unknown>,
): Promise<any[]> {
  try {
    const result = await alchemyRpc(host, 'alchemy_getAssetTransfers', [
      {
        fromBlock: '0x0',
        toBlock: 'latest',
        withMetadata: false,
        order: 'desc',
        maxCount: `0x${TRANSFER_LIMIT.toString(16)}`,
        ...params,
      },
    ]);
    const transfers = (result as { transfers?: unknown })?.transfers;
    return Array.isArray(transfers) ? transfers : [];
  } catch {
    return [];
  }
}

/**
 * Batch-resolve block timestamps (asset transfers only carry block numbers).
 * Fail-soft: missing timestamps fall back to epoch 0 and those rows sort last.
 */
async function fetchBlockTimestamps(host: string, blockNums: string[]): Promise<void> {
  const missing = [
    ...new Set(blockNums.filter((b) => b && !blockTimestampCache.has(`${host}:${b}`))),
  ];
  if (!missing.length) return;
  const url = alchemyUrl(host);
  if (!url) return;
  for (let i = 0; i < missing.length; i += BLOCK_TS_CHUNK) {
    const chunk = missing.slice(i, i + BLOCK_TS_CHUNK);
    const idToBlock = new Map<number, string>();
    const body = chunk.map((blockNum, index) => {
      const id = index + 1;
      idToBlock.set(id, blockNum);
      return { jsonrpc: '2.0', id, method: 'eth_getBlockByNumber', params: [blockNum, false] };
    });
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      const rows = (await response.json().catch(() => null)) as
        | Array<{ id?: number; result?: { timestamp?: string } }>
        | null;
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const blockNum = typeof row.id === 'number' ? idToBlock.get(row.id) : undefined;
        const timestamp = row.result?.timestamp;
        if (!blockNum || !timestamp) continue;
        const seconds = parseInt(timestamp, 16);
        if (Number.isFinite(seconds) && seconds > 0) {
          blockTimestampCache.set(`${host}:${blockNum}`, seconds);
        }
      }
    } catch {
      // keep rows; their createdAt falls back to epoch 0
    }
  }
  if (blockTimestampCache.size > BLOCK_TS_CACHE_MAX) {
    const excess = blockTimestampCache.size - BLOCK_TS_CACHE_MAX;
    let removed = 0;
    for (const key of blockTimestampCache.keys()) {
      blockTimestampCache.delete(key);
      if (++removed >= excess) break;
    }
  }
}

function toAddress(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function parseTimestamp(host: string, blockNum: unknown): Date {
  const key = typeof blockNum === 'string' ? `${host}:${blockNum}` : '';
  const seconds = key ? blockTimestampCache.get(key) : undefined;
  if (seconds && seconds > 0) return new Date(seconds * 1000);
  return new Date(0);
}

/**
 * Exact amount from Alchemy's rawContract (hex units + hex decimals), falling
 * back to the pre-scaled float `value` when raw fields are absent.
 */
function parseAmount(transfer: any): number {
  const raw = transfer?.rawContract?.value;
  const decimal = transfer?.rawContract?.decimal;
  if (typeof raw === 'string' && /^0x[0-9a-fA-F]+$/.test(raw)) {
    try {
      const decimals =
        typeof decimal === 'string' && /^0x[0-9a-fA-F]+$/.test(decimal)
          ? parseInt(decimal, 16)
          : 18;
      if (Number.isFinite(decimals) && decimals >= 0 && decimals <= 36) {
        return Number(BigInt(raw)) / 10 ** decimals;
      }
    } catch {
      // fall through to float value
    }
  }
  const value = Number(transfer?.value);
  return Number.isFinite(value) ? value : 0;
}

function symbolFromTransfer(transfer: any, kind: 'native' | 'erc20'): string {
  if (kind === 'native') return 'ETH';
  const raw = String(transfer?.asset || '').trim();
  if (raw) return raw.toUpperCase();
  return 'TOKEN';
}

/**
 * Fetch recent native + ERC-20 activity for `walletAddress` on primary chains.
 * Deduplicates by (chain, hash, token, direction, amount, contract) so a hash
 * that appears in more than one category yields one row.
 */
export async function fetchOnChainTransfers(walletAddress: string): Promise<OnChainTransfer[]> {
  const address = toAddress(walletAddress);
  if (!address || !/^0x[a-f0-9]{40}$/.test(address)) return [];

  const seen = new Set<string>();
  const transfers: OnChainTransfer[] = [];

  const push = (transfer: OnChainTransfer) => {
    if (transfer.amount <= 0) return;
    const key = [
      transfer.chain,
      transfer.txHash.toLowerCase(),
      transfer.tokenSymbol,
      transfer.direction,
      transfer.amount,
      transfer.contractAddress || 'native',
    ].join(':');
    if (seen.has(key)) return;
    seen.add(key);
    transfers.push(transfer);
  };

  const collect = async ({ chain, host }: AlchemyChain) => {
    if (!alchemyUrl(host)) return;
    const wallet = address;

    // Rounds keep the burst under the free-tier CU/s window: market-rate
    // calls first, then internal traces (higher cost, unsupported on Arbitrum
    // — combining them into one category array would fail the whole query).
    const [extIn, extOut, tokIn, tokOut] = await Promise.all([
      getAssetTransfers(host, { toAddress: wallet, category: ['external'] }),
      getAssetTransfers(host, { fromAddress: wallet, category: ['external'] }),
      getAssetTransfers(host, { toAddress: wallet, category: ['erc20'] }),
      getAssetTransfers(host, { fromAddress: wallet, category: ['erc20'] }),
    ]);
    const [intIn, intOut] = await Promise.all([
      getAssetTransfers(host, { toAddress: wallet, category: ['internal'] }),
      getAssetTransfers(host, { fromAddress: wallet, category: ['internal'] }),
    ]);

    const groups: Array<{ rows: any[]; kind: 'native' | 'erc20' }> = [
      { rows: extIn, kind: 'native' },
      { rows: extOut, kind: 'native' },
      { rows: intIn, kind: 'native' },
      { rows: intOut, kind: 'native' },
      { rows: tokIn, kind: 'erc20' },
      { rows: tokOut, kind: 'erc20' },
    ];

    const blockNums = groups.flatMap((g) =>
      g.rows.map((row) => String(row?.blockNum || '')).filter(Boolean),
    );
    await fetchBlockTimestamps(host, blockNums);

    for (const { rows, kind } of groups) {
      for (const row of rows) {
        const hash = String(row?.hash || '');
        if (!hash) continue;
        const from = toAddress(row.from);
        const to = toAddress(row.to);
        if (!from || !to) continue;
        const incoming = to === wallet && from !== wallet;
        const outgoing = from === wallet && to !== wallet;
        if (!incoming && !outgoing) continue;
        // Self-transfers are noise for the history list.
        if (incoming && outgoing) continue;
        const amount = parseAmount(row);
        if (amount <= 0) continue;
        const contract =
          kind === 'erc20' ? toAddress(row?.rawContract?.address || row?.contractAddress) : '';
        push({
          chain,
          txHash: hash,
          direction: incoming ? 'incoming' : 'outgoing',
          tokenSymbol: symbolFromTransfer(row, kind),
          amount,
          createdAt: parseTimestamp(host, row.blockNum),
          fromAddress: from,
          toAddress: to,
          contractAddress: contract || null,
          kind,
        });
      }
    }
  };

  // Chains sequentially: each chain bursts ≤4 market-rate calls, staying under
  // the shared Alchemy key's rate window while other chains still run.
  for (const entry of ALCHEMY_CHAINS) {
    try {
      await collect(entry);
    } catch {
      // fail-open per chain
    }
  }

  transfers.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return transfers;
}
