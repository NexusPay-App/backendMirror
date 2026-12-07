import type { SolanaConfig } from '../config/solana';

/**
 * Signature confirmation.
 *
 * A websocket subscription tells us the moment a transaction lands, which is
 * cheaper than polling and reacts faster on a busy provider. The subscription
 * is capped by a timeout and always falls back to `getSignatureStatuses`, so a
 * provider without websockets (or a dropped socket) cannot stall an order.
 */
export type ConfirmOutcome =
  | { state: 'confirmed'; slot?: number }
  | { state: 'failed'; error: unknown }
  | { state: 'pending' };

export function websocketConfirmationEnabled(): boolean {
  return process.env.STOCK_USE_WEBSOCKET_CONFIRMATION !== 'false';
}

async function poll(
  connection: any,
  signature: string,
  attempts: number,
  intervalMs: number,
): Promise<ConfirmOutcome> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const statuses = await connection
      .getSignatureStatuses([signature], { searchTransactionHistory: true })
      .catch(() => null);
    const status = statuses?.value?.[0];
    if (status?.err) return { state: 'failed', error: status.err };
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized')
      return { state: 'confirmed', slot: status.slot };
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return { state: 'pending' };
}

export async function confirmSolanaSignature(
  config: SolanaConfig,
  signature: string,
  options: { timeoutMs?: number } = {},
): Promise<ConfirmOutcome> {
  const { Connection } = await import('@solana/web3.js');
  const connection = new Connection(config.rpc, 'confirmed');
  const timeoutMs = options.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;

  if (websocketConfirmationEnabled()) {
    const outcome = await new Promise<ConfirmOutcome | null>(resolve => {
      let settled = false;
      const finish = (value: ConfirmOutcome) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const timer = setTimeout(() => finish({ state: 'pending' }), timeoutMs);
      const subscription = connection.onSignature(
        signature,
        (result: any, context: any) => {
          clearTimeout(timer);
          if (result?.err) finish({ state: 'failed', error: result.err });
          else finish({ state: 'confirmed', slot: context?.slot });
          void connection.removeSignatureListener(subscription).catch(() => undefined);
        },
        'confirmed',
      );
    });
    if (outcome && outcome.state !== 'pending') return outcome;
  }

  const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1_500));
  return poll(connection, signature, remaining, 1_500);
}
