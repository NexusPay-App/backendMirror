export type ChainId = 'stellar' | 'solana';

const LABELS: Record<ChainId, string> = { stellar: 'Stellar', solana: 'Solana' };

export function chainLabel(chain: ChainId): string {
  return LABELS[chain];
}

export class ChainPaymentError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
    this.name = 'ChainPaymentError';
  }
}

/**
 * Map internal failures onto safe, client-facing errors. Provider payloads,
 * signed envelopes and key material never cross this boundary.
 */
export function chainPaymentError(chain: ChainId, error: unknown): ChainPaymentError {
  if (error instanceof ChainPaymentError) return error;
  const label = chainLabel(chain);
  const message = error instanceof Error ? error.message : '';
  if (/not enabled|not available|UNAVAILABLE/i.test(message))
    return new ChainPaymentError(
      'NETWORK_UNAVAILABLE',
      `${label} is not available on this deployment.`,
      503,
    );
  if (/insufficient|balance is lower|balance is too low|rent|reserve/i.test(message))
    return new ChainPaymentError(
      'INSUFFICIENT_BALANCE',
      `Your ${label} balance does not cover this amount plus the network fee.`,
    );
  if (/Idempotency-Key|Another payment|different payment/i.test(message))
    return new ChainPaymentError(
      'PAYMENT_IN_PROGRESS',
      `An earlier ${label} payment needs confirmation. Check activity before starting another.`,
      409,
    );
  if (/recipient/i.test(message))
    return new ChainPaymentError(
      'RECIPIENT_NOT_FOUND',
      'This recipient is not registered with NexusPay. Check the details or use their address.',
      404,
    );
  if (/address/i.test(message))
    return new ChainPaymentError(
      'INVALID_ADDRESS',
      `That ${label} address is not valid. Check it and try again.`,
    );
  if (/amount|decimal|CAP_EXCEEDED|minimum/i.test(message))
    return new ChainPaymentError(
      'INVALID_PAYMENT',
      'Check the recipient and amount, then try again.',
    );
  return new ChainPaymentError(
    'CHAIN_UNAVAILABLE',
    `The ${label} network could not prepare this payment. No new payment was submitted.`,
    503,
  );
}
