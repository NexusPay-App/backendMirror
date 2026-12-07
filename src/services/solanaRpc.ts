import type { SolanaConfig } from '../config/solana';

const TIMEOUT_MS = 20_000;

export class SolanaRpcError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SolanaRpcError';
  }
}

/** Endpoints to try, in order. */
export function solanaRpcEndpoints(config: SolanaConfig): string[] {
  return Array.from(new Set([config.rpc, config.fallbackRpc].filter(Boolean) as string[]));
}

async function call<T>(endpoint: string, method: string, params: unknown[]): Promise<T> {
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new SolanaRpcError(0, 'Solana RPC is unreachable');
  }
  if (!response.ok) throw new SolanaRpcError(response.status, 'Solana RPC rejected the request');
  const payload = (await response.json().catch(() => null)) as
    | { result?: T; error?: { message?: string } }
    | null;
  if (!payload) throw new SolanaRpcError(502, 'Solana RPC returned an invalid response');
  if (payload.error) throw new SolanaRpcError(502, 'Solana RPC returned an error result');
  return payload.result as T;
}

/**
 * JSON-RPC 2.0 over the allowlisted endpoint.
 *
 * A transport failure or a 5xx moves to the fallback endpoint, so one provider
 * outage does not stop balance reads or reconciliation. A 4xx is a request
 * problem and is returned as-is rather than retried somewhere else.
 */
export async function solanaRpc<T>(
  config: SolanaConfig,
  method: string,
  params: unknown[] = [],
): Promise<T> {
  const endpoints = solanaRpcEndpoints(config);
  let lastError: unknown;

  for (const endpoint of endpoints) {
    try {
      return await call<T>(endpoint, method, params);
    } catch (error) {
      lastError = error;
      const status = error instanceof SolanaRpcError ? error.status : 0;
      if (status !== 0 && status < 500) throw error;
      console.warn('[solanaRpc] endpoint failed', {
        method,
        host: (() => {
          try {
            return new URL(endpoint).hostname;
          } catch {
            return 'invalid';
          }
        })(),
        status,
      });
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new SolanaRpcError(0, 'Solana RPC is unreachable');
}
