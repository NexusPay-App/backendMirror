import bs58 from 'bs58';
import { Schema, model, models } from 'mongoose';
import { ChainPaymentError } from '../services/chainErrors';
import type { SolanaConfig } from '../config/solana';
import { stockLog } from './observability';

/**
 * SOL funding for tokenized-stock orders.
 *
 * The user is the swap's fee payer and owns every token account, so a fresh
 * Google sign-up with no SOL cannot check in even when it holds USDC. This
 * module lets the NexusPay fee account cover the two things that actually block
 * that order — the output token account's rent and a small SOL float — and
 * nothing more:
 *
 *   - it is off unless `STOCKS_SOL_SPONSORSHIP_ENABLED=true`;
 *   - each grant is capped per top-up, per user per day and globally per day;
 *   - when the float is still short the caller gets a plain balance error.
 */
const GRANT_SCHEMA = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    address: String,
    lamports: { type: String, required: true },
    reason: { type: String, enum: ['top-up', 'token-account-rent'], required: true },
    signature: String,
  },
  { timestamps: true },
);
GRANT_SCHEMA.index({ userId: 1, createdAt: -1 });

export const StockSolGrant =
  models.StockSolGrant || model('StockSolGrant', GRANT_SCHEMA);

export interface StockFundingInput {
  userId: unknown;
  address: string;
  outputMint: string;
  outputSymbol: string;
  outputTokenProgram: 'token-2022' | 'spl-token';
  /** Network fee + rent the swap needs the user to be able to pay. */
  requiredSolUnits: bigint;
  currentSolUnits: bigint;
}

export interface StockFundingResult {
  sponsoredUnits: bigint;
  createdTokenAccount: boolean;
  /** True when a sponsor step ran, for logs and the order receipt. */
  sponsored: boolean;
}

export function stockSolSponsorshipEnabled(): boolean {
  return process.env.STOCKS_SOL_SPONSORSHIP_ENABLED === 'true';
}

function lamports(name: string, fallback: number): number {
  const configured = Number(process.env[name] || fallback);
  return Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : fallback;
}

export function stockSolTopUpLimits() {
  return {
    perTopUp: lamports('STOCKS_SOL_TOPUP_LAMPORTS', 20_000_000),
    perUserDaily: lamports('STOCKS_SOL_TOPUP_DAILY_LAMPORTS', 40_000_000),
    globalDaily: lamports('STOCKS_SOL_TOPUP_GLOBAL_DAILY_LAMPORTS', 1_000_000_000),
  };
}

function utf8Bytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'utf8'));
}

async function feePayer() {
  const encoded = process.env.STOCKS_FEE_PAYER_SECRET_KEY?.trim();
  if (!encoded)
    throw new ChainPaymentError(
      'STOCKS_FUNDING_UNAVAILABLE',
      'SOL sponsorship is switched on but the fee account is not configured.',
      503,
    );

  const { Keypair } = await import('@solana/web3.js');
  let secret: Uint8Array;
  if (encoded.startsWith('[')) {
    const parsed = JSON.parse(encoded) as number[];
    secret = Uint8Array.from(parsed);
  } else if (/^[0-9a-fA-F]{64}$/.test(encoded) || /^[0-9a-fA-F]{128}$/.test(encoded)) {
    secret = Uint8Array.from(Buffer.from(encoded, 'hex'));
  } else {
    secret = Uint8Array.from(bs58.decode(encoded));
  }
  try {
    return Keypair.fromSecretKey(secret);
  } catch {
    throw new ChainPaymentError(
      'STOCKS_FUNDING_UNAVAILABLE',
      'The SOL fee account key is not a valid Solana secret key.',
      503,
    );
  }
}

function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

async function grantedLamports(userId: unknown, now: Date): Promise<{ user: number; global: number }> {
  const [userRows, globalRows] = await Promise.all([
    StockSolGrant.find(
      { userId, createdAt: { $gte: startOfUtcDay(now) } },
      { lamports: 1 },
    ).lean<any[]>(),
    StockSolGrant.find({ createdAt: { $gte: startOfUtcDay(now) } }, { lamports: 1 }).lean<any[]>(),
  ]);
  const total = (rows: any[]) =>
    rows.reduce((sum, row) => sum + Number(row.lamports || 0), 0);
  return { user: total(userRows || []), global: total(globalRows || []) };
}

/**
 * Create the output token account with the fee account as payer, so the user
 * does not need the rent lamports before their first check-in.
 */
async function sponsorTokenAccount(input: StockFundingInput, config: SolanaConfig): Promise<boolean> {
  const { Connection, PublicKey } = await import('@solana/web3.js');
  const spl: any = await import('@solana/spl-token');
  const payer = await feePayer();
  const connection = new Connection(config.rpc, 'confirmed');
  const owner = new PublicKey(input.address);
  const mint = new PublicKey(input.outputMint);
  const tokenProgram =
    input.outputTokenProgram === 'token-2022'
      ? spl.TOKEN_2022_PROGRAM_ID
      : spl.TOKEN_PROGRAM_ID;

  const existing = await connection
    .getParsedTokenAccountsByOwner(owner, { mint, programId: tokenProgram })
    .then(result => result.value.length > 0)
    .catch(() => false);
  if (existing) return false;

  await spl.getOrCreateAssociatedTokenAccount(connection, payer, mint, owner, {
    commitment: 'confirmed',
    tokenProgram,
  });
  await StockSolGrant.create({
    userId: input.userId,
    address: input.address,
    lamports: '0',
    reason: 'token-account-rent',
  });
  stockLog('stock.funding.token_account', {
    userId: String(input.userId),
    address: input.address,
    symbol: input.outputSymbol,
  });
  return true;
}

/**
 * Fund an order enough to succeed, or explain why it cannot.
 *
 * Call after the balance reads and before the Jupiter quote. A no-op when
 * sponsorship is off, which keeps the old behaviour exactly.
 */
export async function ensureStockSolFunding(
  input: StockFundingInput,
  config: SolanaConfig,
  now: Date = new Date(),
): Promise<StockFundingResult> {
  if (!stockSolSponsorshipEnabled())
    return { sponsoredUnits: 0n, createdTokenAccount: false, sponsored: false };

  const createdTokenAccount = await sponsorTokenAccount(input, config);

  const deficit = input.requiredSolUnits - input.currentSolUnits;
  if (deficit <= 0n)
    return { sponsoredUnits: 0n, createdTokenAccount, sponsored: createdTokenAccount };

  const limits = stockSolTopUpLimits();
  const used = await grantedLamports(input.userId, now);
  const perUserLeft = Math.max(0, limits.perUserDaily - used.user);
  const globalLeft = Math.max(0, limits.globalDaily - used.global);
  const surplus = 5_000_000; // 0.005 SOL float so the next order is not blocked again
  const wanted = Number(deficit) + surplus;
  const grant = Math.min(wanted, limits.perTopUp, perUserLeft, globalLeft);

  if (grant <= 0) {
    stockLog('stock.funding.cap_reached', {
      userId: String(input.userId),
      usedToday: used.user,
      globalUsedToday: used.global,
    });
    throw new ChainPaymentError(
      'INSUFFICIENT_BALANCE',
      'This account is out of SOL for network fees and the automatic top-up limit for today has been reached. Add a small amount of SOL to continue.',
      400,
    );
  }

  const { Connection, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } =
    await import('@solana/web3.js');
  const payer = await feePayer();
  const connection = new Connection(config.rpc, 'confirmed');
  const transaction = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: new PublicKey(input.address),
      lamports: grant,
    }),
  );
  const signature = await sendAndConfirmTransaction(connection, transaction, [payer], {
    commitment: 'confirmed',
  });

  await StockSolGrant.create({
    userId: input.userId,
    address: input.address,
    lamports: String(grant),
    reason: 'top-up',
    signature,
  });
  stockLog('stock.funding.top_up', {
    userId: String(input.userId),
    address: input.address,
    lamports: grant,
    signature,
  });

  return { sponsoredUnits: BigInt(grant), createdTokenAccount, sponsored: true };
}

/** Exported for tests: the exact shortfall message the UI receives. */
export function stockSolShortfallError(): ChainPaymentError {
  return new ChainPaymentError(
    'INSUFFICIENT_BALANCE',
    'Keep at least 0.01 SOL in this account to pay the swap fee and token-account rent.',
    400,
  );
}
