export class TonPaymentError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
    this.name = 'TonPaymentError';
  }
}

/**
 * Map internal failures onto safe, client-facing errors. Provider payloads,
 * signed cells and key material never cross this boundary.
 */
export function tonPaymentError(error: unknown): TonPaymentError {
  if (error instanceof TonPaymentError) return error;
  const message = error instanceof Error ? error.message : '';
  if (/not enabled|not available|UNAVAILABLE/i.test(message))
    return new TonPaymentError(
      'NETWORK_UNAVAILABLE',
      'TON is not available on this deployment.',
      503,
    );
  if (/insufficient|balance is lower|balance is too low/i.test(message))
    return new TonPaymentError(
      'INSUFFICIENT_BALANCE',
      'Your TON balance does not cover this amount plus the network fee.',
    );
  if (/Idempotency-Key|Another payment|different payment/i.test(message))
    return new TonPaymentError(
      'PAYMENT_IN_PROGRESS',
      'An earlier TON payment needs confirmation. Check transaction history before starting another.',
      409,
    );
  if (/recipient/i.test(message))
    return new TonPaymentError(
      'RECIPIENT_NOT_FOUND',
      'This recipient is not registered with NexusPay. Check the details or use their TON address.',
      404,
    );
  if (/address/i.test(message))
    return new TonPaymentError(
      'INVALID_ADDRESS',
      'That TON address is not valid. Check it and try again.',
    );
  if (/amount|decimal|CAP_EXCEEDED/i.test(message))
    return new TonPaymentError(
      'INVALID_PAYMENT',
      'Check the recipient and amount, then try again.',
    );
  return new TonPaymentError(
    'TON_UNAVAILABLE',
    'The TON network could not prepare this payment. No new payment was submitted.',
    503,
  );
}
