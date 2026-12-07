/**
 * Jupiter Swap API (permissionless aggregation).
 *
 * Quote → build transaction → simulate → sign locally → send. No issuer
 * onboarding is required, which is why V1 uses this instead of xChange RFQ.
 * Docs: https://dev.jup.ag/docs/swap-api
 */
const DEFAULT_BASE = 'https://lite-api.jup.ag/swap/v1';
const TIMEOUT_MS = 20_000;

export class JupiterApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'JupiterApiError';
  }
}

export interface JupiterQuote {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct?: string;
  routePlan?: unknown[];
  [key: string]: unknown;
}

export interface JupiterSwapResponse {
  swapTransaction: string;
  lastValidBlockHeight?: number;
  prioritizationFeeLamports?: number;
  simulationError?: unknown;
}

function baseUrl(): string {
  return (process.env.JUPITER_SWAP_API_URL || DEFAULT_BASE).replace(/\/+$/, '');
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new JupiterApiError(0, 'The Jupiter swap service is unreachable');
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new JupiterApiError(
      response.status,
      `The Jupiter swap service rejected the request${detail ? `: ${detail.slice(0, 200)}` : ''}`,
    );
  }
  const payload = (await response.json().catch(() => null)) as T | null;
  if (!payload) throw new JupiterApiError(502, 'The Jupiter swap service returned an invalid response');
  return payload;
}

export async function requestJupiterQuote(input: {
  inputMint: string;
  outputMint: string;
  amountUnits: bigint;
  slippageBps: number;
}): Promise<JupiterQuote> {
  if (!input.inputMint || !input.outputMint)
    throw new JupiterApiError(400, 'Both a source and destination mint are required');
  if (input.inputMint === input.outputMint)
    throw new JupiterApiError(400, 'Source and destination mints must differ');
  if (input.amountUnits <= 0n) throw new JupiterApiError(400, 'The swap amount must be positive');

  const params = new URLSearchParams({
    inputMint: input.inputMint,
    outputMint: input.outputMint,
    amount: input.amountUnits.toString(),
    slippageBps: String(Math.min(1_000, Math.max(0, Math.floor(input.slippageBps)))),
    swapMode: 'ExactIn',
    // Thin equity routes are safer when the router cannot wander through
    // arbitrary low-liquidity intermediate mints.
    restrictIntermediateTokens: 'true',
  });
  const quote = await request<JupiterQuote>(`/quote?${params.toString()}`, { method: 'GET' });
  if (!quote?.outAmount || BigInt(quote.outAmount) <= 0n)
    throw new JupiterApiError(502, 'No swap route is available for this order right now');
  if (quote.inputMint !== input.inputMint || quote.outputMint !== input.outputMint)
    throw new JupiterApiError(502, 'The swap route did not match the requested mints');
  return quote;
}

/**
 * Builds the swap transaction for the user's own account.
 *
 * The user is the fee payer and the owner of every token account, so they pay
 * the base and priority fee plus any ATA rent the route needs. No platform fee
 * account is passed and NexusPay does not subsidise SOL here; the order service
 * therefore requires STOCK_SOL_FEE_BUFFER_UNITS in the account before quoting.
 * `wrapAndUnwrapSol` stays false because the V1 pairs are stablecoin ↔ xStock, so
 * no wrapped SOL account is created or closed behind the user's back.
 */
export async function buildJupiterSwap(
  quoteResponse: JupiterQuote,
  userPublicKey: string,
): Promise<JupiterSwapResponse> {
  const swap = await request<JupiterSwapResponse>('/swap', {
    method: 'POST',
    body: JSON.stringify({
      quoteResponse,
      userPublicKey,
      wrapAndUnwrapSol: false,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: { maxLamports: 1_000_000, priorityLevel: 'high' },
      },
    }),
  });
  if (!swap?.swapTransaction)
    throw new JupiterApiError(502, 'The Jupiter swap service returned no transaction');
  return swap;
}
