import type { StellarConfig } from '../config/stellar';

const TIMEOUT_MS = 20_000;

export class StellarRpcError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'StellarRpcError';
  }
}

/**
 * Horizon calls are pinned to the allowlisted origin resolved in config, so no
 * caller-supplied value can redirect the request.
 */
export async function stellarFetch(
  config: StellarConfig,
  path: string,
  init?: { method?: string; body?: string; contentType?: string },
): Promise<{ status: number; data: any }> {
  let response: Response;
  try {
    response = await fetch(`${config.horizon}${path}`, {
      method: init?.method || 'GET',
      headers: init?.body
        ? { 'Content-Type': init.contentType || 'application/json' }
        : undefined,
      body: init?.body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new StellarRpcError(0, 'Stellar Horizon is unreachable');
  }

  const text = await response.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new StellarRpcError(response.status, 'Stellar Horizon returned an invalid response');
  }
  if (!response.ok) {
    const detail =
      data?.extras?.result_codes?.transaction ||
      data?.extras?.result_codes?.operations?.join(',') ||
      data?.title ||
      '';
    throw new StellarRpcError(response.status, `Stellar Horizon rejected the request ${detail}`.trim());
  }
  return { status: response.status, data };
}
