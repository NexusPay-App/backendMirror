import { TonClient } from '@ton/ton';
import { getTonConfig, type TonNetwork } from '../config/ton';

const clients = new Map<TonNetwork, TonClient>();

/**
 * Shared, network-pinned client. The endpoint was allowlisted and forced to
 * HTTPS in getTonConfig, so no request can be redirected to an arbitrary host.
 */
export function getTonClient(network: TonNetwork): TonClient {
  const cached = clients.get(network);
  if (cached) return cached;
  const config = getTonConfig(network);
  if (!config.enabled) throw new Error('TON network is not available');
  const client = new TonClient({
    endpoint: config.rpc,
    apiKey: config.apiKey,
    timeout: 20_000,
  });
  clients.set(network, client);
  return client;
}

/** Test seam: drop cached clients after an environment change. */
export function resetTonClients() {
  clients.clear();
}

/** Verify the endpoint answers before a send path trusts it. */
export async function assertTonInfrastructure(network: TonNetwork) {
  const client = getTonClient(network);
  const info = await client.getMasterchainInfo();
  if (!Number.isInteger(info.latestSeqno) || info.latestSeqno <= 0)
    throw new Error('TON endpoint returned an invalid masterchain state');
  return info;
}
