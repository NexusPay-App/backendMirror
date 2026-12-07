import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { formatAmount, parseAmount } from '../utils/amounts';
import { getSolanaConfig, SOLANA_DECIMALS } from '../config/solana';
import { ChainPaymentError } from '../services/chainErrors';
import {
  getSolanaAssetBalanceUnits,
  getSolanaBalanceUnits,
  resolveSolanaAccount,
} from '../services/solanaWallet';
import { withWalletKey } from '../services/walletKey';
import { assertStockEligible, type StockEligibilityContext } from './compliance';
import { requireStockConsent } from './consent';
import { assertStockDailyCap } from './limits';
import { stockAlert, stockLog } from './observability';
import { ensureStockSolFunding, stockSolShortfallError } from './solFunding';
import { buildJupiterSwap, requestJupiterQuote, type JupiterQuote } from './jupiterClient';
import {
  displayToRawUnits,
  getStockSnapshot,
  multiplierPpm,
  rawToDisplayUnits,
  type StockSnapshot,
} from './market';
import {
  STABLE_COINS,
  STOCK_NETWORK,
  STOCK_QUOTE_TTL_MS,
  STOCK_SOL_FEE_BUFFER_UNITS,
  maxNotionalUsd,
  maxPriceImpactPct,
  minNotionalUsd,
  stockAsset,
  stockSlippageBps,
  type StablecoinSymbol,
  type StockSide,
  type StockSymbol,
} from './solanaAssets.config';
import { STOCK_ACTIVE_STATUSES, StockOrder } from './stockOrder';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,100}$/;

/** How much a Jupiter price may differ from the issuer price before refusing. */
export function maxQuoteDeviationBps(): number {
  const configured = Number(process.env.STOCK_MAX_QUOTE_DEVIATION_BPS || '200');
  return Number.isFinite(configured) && configured >= 0 ? configured : 200;
}

/** Blocks between an expired blockhash and declaring the transaction dropped. */
export function confirmGraceBlocks(): number {
  const configured = Number(process.env.STOCK_CONFIRM_GRACE_BLOCKS || '30');
  return Number.isFinite(configured) && configured >= 0 ? configured : 30;
}

/** After this long, an unconfirmed but valid transaction is a stuck order. */
export function confirmTimeoutMs(): number {
  const configured = Number(process.env.STOCK_CONFIRM_TIMEOUT_MS || '120000');
  return Number.isFinite(configured) && configured > 0 ? configured : 120_000;
}

export interface StockOrderInput {
  symbol: string;
  side: StockSide;
  stablecoin: string;
  /** Stablecoin amount for check-in, displayed share quantity for check-out. */
  amount: string;
  slippageBps?: number;
  /** Optional client-side floor, in the received asset's display units. */
  minOutAmount?: string;
}

export interface StockQuoteResult {
  side: StockSide;
  symbol: StockSymbol;
  name: string;
  network: typeof STOCK_NETWORK;
  stablecoin: StablecoinSymbol;
  priceUsd: number;
  priceAsOf?: string;
  multiplier: number;
  slippageBps: number;
  priceImpactPct: number;
  notionalUsd: number;
  inputSymbol: StablecoinSymbol | StockSymbol;
  inputAmount: string;
  outputSymbol: StockSymbol | StablecoinSymbol;
  outputAmount: string;
  /** Minimum received after slippage, display units. */
  minimumReceived: string;
  /** Notice, not a block: the underlying exchange is closed. */
  marketOpen?: boolean;
  marketSession?: string;
  nextMarketChangeAt?: string;
  solSponsored: boolean;
  expiresAt: string;
  indicative: true;
}

interface OrderPlan {
  snapshot: StockSnapshot;
  stable: (typeof STABLE_COINS)[StablecoinSymbol];
  asset: NonNullable<ReturnType<typeof stockAsset>>;
  side: StockSide;
  slippageBps: number;
  jupiterQuote: JupiterQuote;
  inputUnits: bigint;
  outputUnits: bigint;
  inputAmount: string;
  outputAmount: string;
  minimumReceived: string;
  inputSymbol: StablecoinSymbol | StockSymbol;
  outputSymbol: StockSymbol | StablecoinSymbol;
  priceImpactPct: number;
  notionalUsd: number;
  address: string;
  fingerprint: string;
  solSponsored: boolean;
}

function fingerprint(value: {
  side: string;
  symbol: string;
  stablecoin: string;
  amount: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify(['stocks', STOCK_NETWORK, value.side, value.symbol, value.stablecoin, value.amount]))
    .digest('hex');
}

function unsupported(message: string, code = 'UNSUPPORTED_ASSET'): never {
  throw new ChainPaymentError(code, message, 400);
}

async function resolveInput(
  user: { _id: unknown; privateKey?: string },
  input: StockOrderInput,
  context?: StockEligibilityContext,
) {
  if (!input || typeof input !== 'object') unsupported('Supply an order.');
  const asset = stockAsset(String(input.symbol || ''));
  if (!asset) unsupported(`${String(input.symbol || 'That token')} is not a supported tokenized stock.`);

  const stablecoin = String(input.stablecoin || 'USDC').toUpperCase();
  if (stablecoin !== 'USDC' && stablecoin !== 'USDT')
    unsupported('Choose USDC or USDT for this order.');
  const stable = STABLE_COINS[stablecoin as StablecoinSymbol];

  if (input.side !== 'check-in' && input.side !== 'check-out')
    unsupported('The order side must be check-in or check-out.');

  let amount: string;
  try {
    amount = String(input.amount ?? '');
    if (!amount) throw new Error('missing');
  } catch {
    unsupported('Enter an amount for this order.');
  }

  await assertStockEligible(user, context);
  await requireStockConsent(user._id);

  const snapshot = await getStockSnapshot(asset.symbol, STOCK_NETWORK);
  if (snapshot.tradingHalted || snapshot.paused)
    throw new ChainPaymentError(
      'MARKET_UNAVAILABLE',
      `${asset.symbol} is currently paused by the issuer. Check-in and check-out are unavailable.`,
      409,
    );
  if (!snapshot.available || snapshot.priceUsd === null)
    throw new ChainPaymentError(
      'MARKET_DATA_UNAVAILABLE',
      snapshot.unavailableReason || 'Market data for this token is unavailable right now.',
      503,
    );

  const account = await resolveSolanaAccount(user, STOCK_NETWORK);
  return { asset, stable, snapshot, amount, account };
}

/**
 * Refuse a route that is priced away from the issuer's published price. A thin
 * Jupiter route can otherwise fill several percent off the equity price, which
 * looks like a loss the user did not agree to.
 */
function assertQuoteSanity(
  snapshot: StockSnapshot,
  side: StockSide,
  inputAmount: string,
  outputAmount: string,
): void {
  const issuerPrice = Number(snapshot.priceUsd);
  const inAmount = Number(inputAmount);
  const outAmount = Number(outputAmount);
  if (!Number.isFinite(issuerPrice) || issuerPrice <= 0) return;
  if (!Number.isFinite(inAmount) || !Number.isFinite(outAmount)) return;
  if (inAmount <= 0 || outAmount <= 0) return;

  const impliedPrice = side === 'check-in' ? inAmount / outAmount : outAmount / inAmount;
  const deviationBps = (Math.abs(impliedPrice - issuerPrice) / issuerPrice) * 10_000;
  if (deviationBps > maxQuoteDeviationBps())
    throw new ChainPaymentError(
      'PRICE_DEVIATION',
      'The available price is too far from the market price for this token. Try a smaller amount or try again shortly.',
      409,
    );
}

async function buildPlan(
  user: { _id: unknown; privateKey?: string },
  input: StockOrderInput,
  context?: StockEligibilityContext,
): Promise<OrderPlan> {
  const { asset, stable, snapshot, amount, account } = await resolveInput(user, input, context);
  const ppm = multiplierPpm(snapshot.multiplier);
  const slippageBps = Math.min(
    1_000,
    Math.max(0, Math.floor(input.slippageBps ?? stockSlippageBps(asset.symbol))),
  );

  let inputUnits: bigint;
  let quoteInputMint: string;
  let quoteOutputMint: string;
  try {
    if (input.side === 'check-in') {
      inputUnits = parseAmount(amount, stable.decimals);
      quoteInputMint = stable.mint;
      quoteOutputMint = asset.mint;
    } else {
      const displayUnits = parseAmount(amount, asset.decimals);
      inputUnits = displayToRawUnits(displayUnits, ppm);
      quoteInputMint = asset.mint;
      quoteOutputMint = stable.mint;
    }
  } catch (error) {
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      error instanceof Error ? error.message : 'Enter a valid amount.',
      400,
    );
  }
  if (inputUnits <= 0n)
    throw new ChainPaymentError('INVALID_PAYMENT', 'Enter an amount greater than zero.', 400);

  // Notional guard in USD, before any chain work happens.
  const notionalUsd =
    input.side === 'check-in'
      ? Number(formatAmount(inputUnits, stable.decimals))
      : Number(formatAmount(rawToDisplayUnits(inputUnits, ppm), asset.decimals)) *
        (snapshot.priceUsd as number);
  if (notionalUsd < minNotionalUsd())
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      `The smallest tokenized-stock order is $${minNotionalUsd().toFixed(2)}.`,
      400,
    );
  if (notionalUsd > maxNotionalUsd())
    throw new ChainPaymentError(
      'CAP_EXCEEDED',
      `The largest tokenized-stock order is $${maxNotionalUsd().toFixed(2)}.`,
      400,
    );
  await assertStockDailyCap(user._id, notionalUsd);

  const config = getSolanaConfig(STOCK_NETWORK);
  const [assetBalance, solBalance] = await Promise.all([
    input.side === 'check-in'
      ? getSolanaAssetBalanceUnits(config, account.address, {
          symbol: stable.symbol,
          name: stable.name,
          kind: 'spl',
          decimals: stable.decimals,
          mint: stable.mint,
        })
      : getSolanaAssetBalanceUnits(config, account.address, {
          symbol: asset.symbol,
          name: asset.name,
          kind: 'spl',
          decimals: asset.decimals,
          mint: asset.mint,
        }),
    getSolanaBalanceUnits(config, account.address),
  ]);

  if (assetBalance < inputUnits)
    throw new ChainPaymentError(
      'INSUFFICIENT_BALANCE',
      input.side === 'check-in'
        ? `Your ${stable.symbol} balance does not cover this order.`
        : `Your ${asset.symbol} balance does not cover this order.`,
    );

  // Cover the output token account's rent and a small SOL float before the
  // quote, so a brand-new account can check in without holding SOL itself.
  const funding = await ensureStockSolFunding(
    {
      userId: user._id,
      address: account.address,
      outputMint: quoteOutputMint,
      outputSymbol: input.side === 'check-in' ? asset.symbol : stable.symbol,
      outputTokenProgram: input.side === 'check-in' ? 'token-2022' : 'spl-token',
      requiredSolUnits: STOCK_SOL_FEE_BUFFER_UNITS,
      currentSolUnits: solBalance,
    },
    config,
  );
  const availableSol = solBalance + funding.sponsoredUnits;
  if (availableSol < STOCK_SOL_FEE_BUFFER_UNITS) throw stockSolShortfallError();

  const jupiterQuote = await requestJupiterQuote({
    inputMint: quoteInputMint,
    outputMint: quoteOutputMint,
    amountUnits: inputUnits,
    slippageBps,
  });

  const priceImpactPct = Number(jupiterQuote.priceImpactPct ?? 0);
  if (Number.isFinite(priceImpactPct) && priceImpactPct > maxPriceImpactPct())
    throw new ChainPaymentError(
      'PRICE_IMPACT',
      'This order would move the price too far. Try a smaller amount.',
      409,
    );

  const outAmount = BigInt(jupiterQuote.outAmount);
  const minimumOut = BigInt(jupiterQuote.otherAmountThreshold || jupiterQuote.outAmount);
  const outputAmount =
    input.side === 'check-in'
      ? formatAmount(rawToDisplayUnits(outAmount, ppm), asset.decimals)
      : formatAmount(outAmount, stable.decimals);
  const minimumReceived =
    input.side === 'check-in'
      ? formatAmount(rawToDisplayUnits(minimumOut, ppm), asset.decimals)
      : formatAmount(minimumOut, stable.decimals);
  const inputAmount = formatAmount(
    inputUnits,
    input.side === 'check-in' ? stable.decimals : asset.decimals,
  );

  assertQuoteSanity(snapshot, input.side, inputAmount, outputAmount);

  return {
    snapshot,
    stable,
    asset,
    side: input.side,
    slippageBps,
    jupiterQuote,
    inputUnits,
    outputUnits: outAmount,
    inputAmount,
    outputAmount,
    minimumReceived,
    inputSymbol: input.side === 'check-in' ? stable.symbol : asset.symbol,
    outputSymbol: input.side === 'check-in' ? asset.symbol : stable.symbol,
    priceImpactPct: Number.isFinite(priceImpactPct) ? priceImpactPct : 0,
    notionalUsd: Number(notionalUsd.toFixed(2)),
    address: account.address,
    fingerprint: fingerprint({
      side: input.side,
      symbol: asset.symbol,
      stablecoin: stable.symbol,
      amount,
    }),
    solSponsored: funding.sponsored,
  };
}

/** Indicative quote for the UI; submit re-quotes because Jupiter quotes expire. */
export async function quoteStockOrder(
  user: { _id: unknown; privateKey?: string },
  input: StockOrderInput,
  context?: StockEligibilityContext,
): Promise<StockQuoteResult> {
  const plan = await buildPlan(user, input, context);
  return {
    side: plan.side,
    symbol: plan.asset.symbol,
    name: plan.asset.name,
    network: STOCK_NETWORK,
    stablecoin: plan.stable.symbol,
    priceUsd: plan.snapshot.priceUsd as number,
    priceAsOf: plan.snapshot.priceAsOf,
    multiplier: plan.snapshot.multiplier,
    slippageBps: plan.slippageBps,
    priceImpactPct: plan.priceImpactPct,
    notionalUsd: plan.notionalUsd,
    inputSymbol: plan.inputSymbol,
    inputAmount: plan.inputAmount,
    outputSymbol: plan.outputSymbol,
    outputAmount: plan.outputAmount,
    minimumReceived: plan.minimumReceived,
    marketOpen: plan.snapshot.marketOpen,
    marketSession: plan.snapshot.marketSession,
    nextMarketChangeAt: plan.snapshot.nextMarketChangeAt,
    solSponsored: plan.solSponsored,
    expiresAt: new Date(Date.now() + STOCK_QUOTE_TTL_MS).toISOString(),
    indicative: true,
  };
}

/**
 * Build, simulate, sign and broadcast one swap. The Solana signature is
 * computable before broadcast, so it is persisted first; an ambiguous send
 * stays in `review` and is settled by `reconcileStockOrder`.
 */
export async function submitStockOrder(
  user: { _id: unknown; privateKey?: string },
  input: StockOrderInput,
  idempotencyKey: string,
  context?: StockEligibilityContext,
) {
  if (!IDEMPOTENCY_KEY.test(idempotencyKey))
    throw new ChainPaymentError(
      'INVALID_PAYMENT',
      'A stable Idempotency-Key of 16-100 characters is required.',
      400,
    );

  const plan = await buildPlan(user, input, context);

  if (input.minOutAmount) {
    const outDecimals = plan.side === 'check-in' ? plan.asset.decimals : plan.stable.decimals;
    let floor: bigint;
    try {
      floor = parseAmount(input.minOutAmount, outDecimals);
    } catch {
      throw new ChainPaymentError('INVALID_PAYMENT', 'Invalid minimum-received amount.', 400);
    }
    if (plan.outputUnits < floor)
      throw new ChainPaymentError(
        'PRICE_MOVED',
        'The price moved beyond your limit. Request a fresh quote and try again.',
        409,
      );
  }

  const existing = await StockOrder.findOne({ userId: user._id, idempotencyKey });
  if (existing) {
    if (existing.fingerprint !== plan.fingerprint)
      throw new ChainPaymentError(
        'PAYMENT_IN_PROGRESS',
        'Idempotency-Key already belongs to a different order.',
        409,
      );
    // The same request replayed: return the original row, never re-send.
    stockLog('stock.order.idempotent_replay', {
      orderId: String(existing._id),
      userId: String(user._id),
    });
    return existing;
  }

  // One in-flight order per account, checked before the insert so the caller
  // gets a readable error instead of a duplicate-key failure.
  const inFlight = await StockOrder.findOne({
    userId: user._id,
    status: { $in: STOCK_ACTIVE_STATUSES },
  });
  if (inFlight)
    throw new ChainPaymentError(
      'PAYMENT_IN_PROGRESS',
      'Another stock order from this account needs confirmation. Check activity first.',
      409,
    );

  let record;
  try {
    record = await StockOrder.create({
      userId: user._id,
      idempotencyKey,
      fingerprint: plan.fingerprint,
      network: STOCK_NETWORK,
      side: plan.side,
      symbol: plan.asset.symbol,
      stablecoin: plan.stable.symbol,
      stockMint: plan.asset.mint,
      inputAmount: plan.inputAmount,
      inputUnits: plan.inputUnits.toString(),
      outputAmount: plan.outputAmount,
      outputUnits: plan.outputUnits.toString(),
      notionalUsd: plan.notionalUsd,
      priceUsd: plan.snapshot.priceUsd,
      multiplier: plan.snapshot.multiplier,
      slippageBps: plan.slippageBps,
      quote: plan.jupiterQuote,
    });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const retry = await StockOrder.findOne({
      userId: user._id,
      idempotencyKey,
      fingerprint: plan.fingerprint,
    });
    if (retry) return retry;
    throw new ChainPaymentError(
      'PAYMENT_IN_PROGRESS',
      'Another stock order from this account needs confirmation. Check activity first.',
      409,
    );
  }

  stockLog('stock.order.created', {
    orderId: String(record._id),
    userId: String(user._id),
    side: plan.side,
    symbol: plan.asset.symbol,
    notionalUsd: plan.notionalUsd,
    solSponsored: plan.solSponsored,
  });

  try {
    if (!user.privateKey) throw new Error('Solana signing key material is unavailable');
    const { Connection, PublicKey, VersionedTransaction } = await import('@solana/web3.js');
    const config = getSolanaConfig(STOCK_NETWORK);
    const connection = new Connection(config.rpc, 'confirmed');

    const swap = await buildJupiterSwap(plan.jupiterQuote, plan.address);
    if (swap.simulationError)
      throw new ChainPaymentError(
        'SIMULATION_FAILED',
        'This swap would fail on chain. Nothing was submitted; request a fresh quote.',
        409,
      );

    const transaction = VersionedTransaction.deserialize(
      Buffer.from(swap.swapTransaction, 'base64'),
    );

    const simulation = await connection.simulateTransaction(transaction, {
      sigVerify: false,
      replaceRecentBlockhash: false,
    });
    if (simulation.value.err)
      throw new ChainPaymentError(
        'SIMULATION_FAILED',
        'This swap would fail on chain. Nothing was submitted; request a fresh quote.',
        409,
      );

    const signature = await withWalletKey(user.privateKey, String(user._id), key => {
      const signed = key.sign(Buffer.from(transaction.message.serialize()));
      transaction.addSignature(new PublicKey(key.publicKey), Buffer.from(signed));
      return signed;
    });

    record.signedHash = bs58.encode(signature);
    record.lastValidBlockHeight = swap.lastValidBlockHeight;
    record.submittedAt = new Date();
    record.status = 'submitted';
    try {
      await record.save();
    } catch (saveError: any) {
      if (saveError?.code !== 11000) throw saveError;
      record.signedHash = undefined;
      throw new ChainPaymentError(
        'PAYMENT_IN_PROGRESS',
        'Another stock order from this account needs confirmation. Check activity first.',
        409,
      );
    }

    const txSignature = await connection.sendRawTransaction(transaction.serialize(), {
      skipPreflight: false,
      maxRetries: 3,
    });
    record.status = 'pending';
    record.transactionHash = txSignature || record.signedHash;
    await record.save();
    stockLog('stock.order.submitted', {
      orderId: String(record._id),
      signature: record.signedHash,
    });
  } catch (error) {
    const failure =
      error instanceof ChainPaymentError
        ? error
        : new ChainPaymentError(
            'CHAIN_UNAVAILABLE',
            'The Solana network could not prepare this order. No new order was submitted.',
            503,
          );
    stockLog('stock.order.failed', {
      orderId: String(record._id),
      side: plan.side,
      symbol: plan.asset.symbol,
      code: failure.code,
      signed: !!record.signedHash,
    });
    record.status = record.signedHash ? 'review' : 'failed';
    record.failureCode = record.signedHash ? 'SUBMISSION_UNCERTAIN' : failure.code;
    record.failureReason = record.signedHash
      ? 'Submission outcome requires reconciliation; do not retry with a new order key.'
      : failure.message;
    await record.save().catch(() => {});
  }

  return record;
}

/**
 * Settle an in-flight stock order from its signature, once.
 *
 * Three outcomes are distinguished so a dropped transaction is not left
 * "pending" forever and a slow one is not declared dead:
 *   - confirmed / failed by signature status;
 *   - still unknown but the blockhash is long expired → `TX_EXPIRED`;
 *   - still unknown within validity → stays in `review`, counted for alerts.
 * Reconciliation never re-signs or re-sends.
 */
export async function reconcileStockOrder(record: any, now: Date = new Date()) {
  if (!record.signedHash || ['confirmed', 'failed'].includes(record.status)) return record;

  const readStatus = async (connection: any) => {
    const statuses = await connection.getSignatureStatuses([record.signedHash], {
      searchTransactionHistory: true,
    });
    return statuses?.value?.[0];
  };

  try {
    const { Connection } = await import('@solana/web3.js');
    const config = getSolanaConfig(STOCK_NETWORK);
    const connection = new Connection(config.rpc, 'confirmed');

    let status = await readStatus(connection);
    if (status?.err) {
      record.status = 'failed';
      record.failureCode = 'TX_FAILED';
      record.failureReason = 'The Solana network rejected this swap.';
    } else if (
      status?.confirmationStatus === 'confirmed' ||
      status?.confirmationStatus === 'finalized'
    ) {
      record.status = 'confirmed';
      record.transactionHash = record.signedHash;
      record.reconciledAt = now;
    } else {
      const currentHeight = await connection
        .getBlockHeight('confirmed')
        .then((height: number) => height)
        .catch(() => undefined);
      const expired =
        !!record.lastValidBlockHeight &&
        typeof currentHeight === 'number' &&
        currentHeight > record.lastValidBlockHeight + confirmGraceBlocks();

      if (expired) {
        // One last read: a transaction can land in the same slot the blockhash
        // expires. Only declare it dropped when the network still has no record.
        status = await readStatus(connection);
        if (status?.err) {
          record.status = 'failed';
          record.failureCode = 'TX_FAILED';
          record.failureReason = 'The Solana network rejected this swap.';
        } else if (
          status?.confirmationStatus === 'confirmed' ||
          status?.confirmationStatus === 'finalized'
        ) {
          record.status = 'confirmed';
          record.transactionHash = record.signedHash;
        } else {
          record.status = 'failed';
          record.failureCode = 'TX_EXPIRED';
          record.failureReason =
            'This swap expired before the network accepted it. Nothing moved; place a new order.';
        }
        record.reconciledAt = now;
      } else {
        record.reviewAttempts = (record.reviewAttempts || 0) + 1;
        if (record.status !== 'review') {
          record.status = 'review';
          record.failureCode = 'SUBMISSION_UNCERTAIN';
          record.failureReason =
            'Submission outcome requires reconciliation; do not retry with a new order key.';
        }
        const submittedAt = record.submittedAt ? new Date(record.submittedAt).getTime() : 0;
        if (submittedAt && now.getTime() - submittedAt > confirmTimeoutMs()) {
          await stockAlert(
            'stock.stuck.order',
            `${record.symbol} order has not confirmed`,
            {
              orderId: String(record._id),
              signature: record.signedHash,
              ageMs: now.getTime() - submittedAt,
            },
          );
        }
      }
    }
    await record.save();
  } catch (error) {
    stockLog('stock.reconcile.failed', {
      orderId: String(record._id),
      signature: record.signedHash,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  return record;
}

/**
 * 24-hour recheck: any order that never settled is tried once more and, if it
 * still has no outcome, raised as an alert for a human. Never re-submits.
 */
export async function reconcileStaleStockOrders(
  options: { olderThanMs?: number; limit?: number; now?: Date } = {},
): Promise<{ checked: number; unresolved: number }> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - (options.olderThanMs ?? 24 * 3_600_000));
  const rows = await StockOrder.find({
    status: { $in: [...STOCK_ACTIVE_STATUSES] },
    createdAt: { $lte: cutoff },
  })
    .limit(options.limit ?? 100)
    .catch(() => [] as any[]);

  let unresolved = 0;
  for (const row of rows as any[]) {
    await reconcileStockOrder(row, now);
    if (STOCK_ACTIVE_STATUSES.includes(row.status as any)) {
      unresolved += 1;
      await stockAlert('stock.reconcile.unresolved', 'Order still unresolved after 24h', {
        orderId: String(row._id),
        signature: row.signedHash,
        symbol: row.symbol,
        status: row.status,
      });
    }
  }
  return { checked: (rows as any[]).length, unresolved };
}

export function publicStockOrder(record: any) {
  const config = getSolanaConfig(STOCK_NETWORK);
  return {
    id: String(record._id),
    network: STOCK_NETWORK,
    side: record.side,
    symbol: record.symbol,
    stablecoin: record.stablecoin,
    inputAmount: record.inputAmount,
    outputAmount: record.outputAmount,
    notionalUsd: record.notionalUsd,
    priceUsd: record.priceUsd,
    multiplier: record.multiplier,
    status: record.status,
    transactionHash: record.transactionHash,
    explorerUrl: record.transactionHash
      ? `${config.explorer}/tx/${record.transactionHash}${config.cluster}`
      : undefined,
    failureReason: record.failureReason,
    failureCode: record.failureCode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function stockExplorerAddress() {
  const config = getSolanaConfig(STOCK_NETWORK);
  return `${config.explorer}/address`;
}

export const STOCK_SOL_DECIMALS = SOLANA_DECIMALS;
