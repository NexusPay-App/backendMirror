/**
 * On-chain activity for the Stellar and Solana wallet families.
 *
 * Escrow rows only cover app-initiated payments. Faucet credits, direct
 * transfers from another wallet, and testnet funding never hit Escrow, so the
 * history screen used to omit them. This module reads recent activity from the
 * chain itself and normalizes it into the same shape as the BOT/EVM history.
 *
 * Fail-open: a slow or rate-limited public endpoint returns an empty list; the
 * stored app transfers still render.
 */

import { getStellarConfig, type StellarNetwork } from '../config/stellar';
import { getSolanaConfig, type SolanaNetwork } from '../config/solana';
import { solanaAssets } from '../config/chainAssets';
import { solanaRpc } from './solanaRpc';
import { stellarFetch } from './stellarRpc';

export interface ChainActivity {
  chain: 'stellar' | 'solana';
  network: StellarNetwork | SolanaNetwork;
  txHash: string;
  direction: 'incoming' | 'outgoing';
  tokenSymbol: string;
  amount: number;
  createdAt: Date;
  fromAddress: string;
  toAddress: string;
}

const ACTIVITY_LIMIT = 25;
/** Solana needs one RPC call per signature; keep the burst small. */
const SOLANA_SIGNATURE_LIMIT = 8;

function pushUnique(rows: ChainActivity[], row: ChainActivity) {
  if (!row.txHash || !(row.amount > 0) || !row.fromAddress || !row.toAddress) return;
  if (row.fromAddress === row.toAddress) return;
  if (
    rows.some(
      (item) =>
        item.txHash === row.txHash &&
        item.tokenSymbol === row.tokenSymbol &&
        item.direction === row.direction,
    )
  )
    return;
  rows.push(row);
}

/**
 * Recent Stellar payments and account creations (friendbot funding is a
 * `create_account` operation, not a `payment`).
 */
export async function fetchStellarActivity(
  address: string,
  network: StellarNetwork,
): Promise<ChainActivity[]> {
  const config = getStellarConfig(network);
  const { data } = await stellarFetch(
    config,
    `/accounts/${encodeURIComponent(address)}/payments?order=desc&limit=${ACTIVITY_LIMIT}`,
  );
  const records = Array.isArray(data?._embedded?.records) ? data._embedded.records : [];
  const rows: ChainActivity[] = [];

  for (const record of records) {
    let symbol = '';
    let amount = 0;
    let from = '';
    let to = '';
    if (record?.type === 'create_account') {
      symbol = 'XLM';
      amount = Number(record.starting_balance || 0);
      from = String(record.funder || '');
      to = String(record.account || '');
    } else if (record?.type === 'payment') {
      symbol =
        record.asset_type === 'native'
          ? 'XLM'
          : String(record.asset_code || '').toUpperCase();
      amount = Number(record.amount || 0);
      from = String(record.from || '');
      to = String(record.to || '');
    } else {
      continue;
    }
    if (!symbol || !Number.isFinite(amount) || amount <= 0) continue;

    const incoming = to === address;
    const outgoing = from === address;
    if (!incoming && !outgoing) continue;

    pushUnique(rows, {
      chain: 'stellar',
      network,
      txHash: String(record.transaction_hash || ''),
      direction: incoming ? 'incoming' : 'outgoing',
      tokenSymbol: symbol,
      amount,
      createdAt: new Date(record.created_at || Date.now()),
      fromAddress: from,
      toAddress: to,
    });
  }
  return rows;
}

interface SolanaTokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount?: { amount?: string; decimals?: number };
}

interface TokenDelta {
  mint: string;
  owner?: string;
  delta: bigint;
  decimals: number;
}

function tokenDeltas(
  pre: SolanaTokenBalance[] | null | undefined,
  post: SolanaTokenBalance[] | null | undefined,
): TokenDelta[] {
  const result = new Map<string, TokenDelta>();
  const add = (row: SolanaTokenBalance, sign: bigint) => {
    const id = `${row.accountIndex}:${row.mint}`;
    const current: TokenDelta = result.get(id) || {
      mint: row.mint,
      owner: row.owner,
      delta: 0n,
      decimals: row.uiTokenAmount?.decimals ?? 0,
    };
    current.delta += BigInt(row.uiTokenAmount?.amount || '0') * sign;
    result.set(id, current);
  };
  for (const row of post || []) add(row, 1n);
  for (const row of pre || []) add(row, -1n);
  return [...result.values()].filter((row) => row.delta !== 0n);
}

/** Parsed native/system transfers in a transaction, in order. */
function systemTransfers(tx: any): Array<{ from: string; to: string; lamports: number }> {
  const instructions = Array.isArray(tx?.transaction?.message?.instructions)
    ? tx.transaction.message.instructions
    : [];
  const rows: Array<{ from: string; to: string; lamports: number }> = [];
  for (const instruction of instructions) {
    const info = instruction?.parsed?.info;
    if (
      instruction?.parsed?.type === 'transfer' &&
      instruction?.program === 'system' &&
      info?.source &&
      info?.destination
    ) {
      rows.push({
        from: String(info.source),
        to: String(info.destination),
        lamports: Number(info.lamports || 0),
      });
    }
  }
  return rows;
}

/**
 * Recent successful Solana transactions that change the wallet's SOL or SPL
 * balances. Approximate for complex DeFi flows (one row per changed asset), but
 * exact for plain transfers and faucet credits.
 */
export async function fetchSolanaActivity(
  address: string,
  network: SolanaNetwork,
): Promise<ChainActivity[]> {
  const config = getSolanaConfig(network);
  const signatures = await solanaRpc<
    { signature: string; err: unknown; blockTime: number | null }[]
  >(config, 'getSignaturesForAddress', [address, { limit: SOLANA_SIGNATURE_LIMIT }]);

  const candidates = (signatures || [])
    .filter((row) => row?.signature && !row.err)
    .slice(0, SOLANA_SIGNATURE_LIMIT);
  const results = await Promise.allSettled(
    candidates.map((row) =>
      solanaRpc<any>(config, 'getTransaction', [
        row.signature,
        { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 },
      ]),
    ),
  );

  const rows: ChainActivity[] = [];
  const assets = solanaAssets(network);
  const symbolForMint = (mint: string) =>
    assets.find((asset) => asset.mint === mint)?.symbol || '';

  for (const result of results) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    const tx = result.value;
    if (tx.meta?.err) continue;
    const keys: string[] = (tx.transaction?.message?.accountKeys || []).map(
      (key: any) => String(key?.pubkey || key),
    );
    const index = keys.indexOf(address);
    if (index < 0) continue;
    const txHash = String(tx.transaction?.signatures?.[0] || '');
    if (!txHash) continue;
    const createdAt = tx.blockTime ? new Date(tx.blockTime * 1000) : new Date();

    // Native SOL: prefer the parsed system transfer for exact parties and
    // amount; fall back to the balance delta when the instruction is opaque.
    const transfers = systemTransfers(tx);
    const nativeRows = transfers.filter(
      (row) => row.from === address || row.to === address,
    );
    if (nativeRows.length) {
      for (const transfer of nativeRows) {
        pushUnique(rows, {
          chain: 'solana',
          network,
          txHash,
          direction: transfer.from === address ? 'outgoing' : 'incoming',
          tokenSymbol: 'SOL',
          amount: transfer.lamports / 1e9,
          createdAt,
          fromAddress: transfer.from,
          toAddress: transfer.to,
        });
      }
    } else {
      const pre = Number(tx.meta?.preBalances?.[index] || 0);
      const post = Number(tx.meta?.postBalances?.[index] || 0);
      const delta = post - pre;
      const fee = index === 0 ? Number(tx.meta?.fee || 0) : 0;
      const nativeAmount = Math.abs(delta) - fee;
      if (nativeAmount > 0) {
        rows.push({
          chain: 'solana',
          network,
          txHash,
          direction: delta > 0 ? 'incoming' : 'outgoing',
          tokenSymbol: 'SOL',
          amount: nativeAmount / 1e9,
          createdAt,
          fromAddress: delta > 0 ? 'external' : address,
          toAddress: delta > 0 ? address : 'external',
        });
      }
    }

    for (const balance of tokenDeltas(
      tx.meta?.preTokenBalances,
      tx.meta?.postTokenBalances,
    )) {
      // Only balances this wallet owns; token accounts without a visible owner
      // are skipped rather than attributing someone else's transfer.
      if (balance.owner !== address) continue;
      const symbol = symbolForMint(balance.mint);
      if (!symbol) continue;
      const amount = Number(balance.delta) / 10 ** balance.decimals;
      if (!(Math.abs(amount) > 0)) continue;
      const incoming = balance.delta > 0n;
      pushUnique(rows, {
        chain: 'solana',
        network,
        txHash,
        direction: incoming ? 'incoming' : 'outgoing',
        tokenSymbol: symbol,
        amount: Math.abs(amount),
        createdAt,
        fromAddress: incoming ? 'external' : address,
        toAddress: incoming ? address : 'external',
      });
    }
  }

  const unique: ChainActivity[] = [];
  for (const row of rows) pushUnique(unique, row);
  return unique;
}

/** Fetch mainnet (and testnet while enabled) activity for both wallet families. */
export async function fetchChainActivity(options: {
  stellar: (network: StellarNetwork) => Promise<string>;
  solana: (network: SolanaNetwork) => Promise<string>;
  includeTestnet: boolean;
}): Promise<ChainActivity[]> {
  const networks: Array<'mainnet' | 'testnet'> = options.includeTestnet
    ? ['mainnet', 'testnet']
    : ['mainnet'];
  const reads: Promise<ChainActivity[]>[] = [];
  for (const network of networks) {
    reads.push(
      options
        .stellar(network)
        .then((address) => fetchStellarActivity(address, network)),
      options
        .solana(network)
        .then((address) => fetchSolanaActivity(address, network)),
    );
  }
  const results = await Promise.allSettled(reads);
  const rows: ChainActivity[] = [];
  for (const result of results)
    if (result.status === 'fulfilled') rows.push(...result.value);
  return rows;
}
