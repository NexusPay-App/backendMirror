import type { EarnAdapter, EarnChain, EarnProtocol } from './types';
import { EarnRegistryError, getRegistryEntry } from './registry';

const keyOf = (chain: EarnChain, protocol: EarnProtocol): string => `${chain}:${protocol}`;

/**
 * Holds one adapter per chain/protocol pair.
 *
 * Boot code registers implementations here; the rest of the app resolves a
 * vault to its adapter and never imports a protocol module directly. Adding a
 * protocol means adding an adapter file and calling `register` — no route,
 * service or UI branch changes.
 */
export class EarnAdapterRegistry {
  private readonly adapters = new Map<string, EarnAdapter>();

  register(adapter: EarnAdapter): void {
    const key = keyOf(adapter.chain, adapter.protocol);
    if (this.adapters.has(key)) {
      throw new Error(`An Earn adapter is already registered for ${key}`);
    }
    this.adapters.set(key, adapter);
  }

  get(chain: EarnChain, protocol: EarnProtocol): EarnAdapter | undefined {
    return this.adapters.get(keyOf(chain, protocol));
  }

  require(chain: EarnChain, protocol: EarnProtocol): EarnAdapter {
    const adapter = this.get(chain, protocol);
    if (!adapter) {
      throw new EarnRegistryError(
        'UNSUPPORTED_PROTOCOL',
        `No Earn adapter is registered for ${protocol} on ${chain}`,
      );
    }
    return adapter;
  }

  list(): EarnAdapter[] {
    return [...this.adapters.values()];
  }
}

/** Process-wide adapter registry, populated at boot. */
export const earnAdapters = new EarnAdapterRegistry();

/** Resolve the adapter that owns a registry vault id. */
export function resolveVaultAdapter(vaultId: string): EarnAdapter {
  const entry = getRegistryEntry(vaultId);
  if (!entry) {
    throw new EarnRegistryError('UNKNOWN_VAULT', `Vault ${vaultId} is not on the verified allowlist`);
  }
  return earnAdapters.require(entry.chain, entry.protocol);
}
