import type { EarnAsset, EarnChain, EarnProtocol } from './types';
import { VERIFIED_VAULTS, type VaultRegistryEntry } from './vaultRegistry';
import { VERIFIED_ADDRESS_MANIFEST, type VerifiedAddressRecord } from './verificationManifest';

const EVM_CHAINS: readonly EarnChain[] = ['ethereum', 'base', 'arbitrum', 'arc'];
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const STELLAR_CONTRACT = /^C[A-Z0-9]{55}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Which chains each protocol is allowed to serve. */
export const PROTOCOL_CHAINS: Readonly<Record<EarnProtocol, readonly EarnChain[]>> = Object.freeze({
  'jupiter-lend': ['solana'],
  'aave-v3': ['ethereum', 'base', 'arbitrum'],
  morpho: ['ethereum', 'base', 'arbitrum', 'arc'],
  'blend-v2': ['stellar'],
  'arc-erc4626': ['arc'],
});

/** Which assets each protocol is allowed to serve. */
export const PROTOCOL_ASSETS: Readonly<Record<EarnProtocol, readonly EarnAsset[]>> = Object.freeze({
  'jupiter-lend': ['USDC', 'USDT'],
  'aave-v3': ['USDC', 'USDT'],
  morpho: ['USDC', 'USDT'],
  'blend-v2': ['USDC'],
  'arc-erc4626': ['USDC', 'EURC'],
});

export type EarnRegistryErrorCode =
  | 'UNKNOWN_VAULT'
  | 'INVALID_ADDRESS'
  | 'UNSUPPORTED_PROTOCOL'
  | 'UNSUPPORTED_ASSET'
  | 'REGISTRY_INTEGRITY';

export class EarnRegistryError extends Error {
  constructor(
    readonly code: EarnRegistryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EarnRegistryError';
  }
}

/** Canonical form of an address for its chain family. Throws on malformed input. */
export function normalizeVaultAddress(chain: EarnChain, address: string): string {
  const trimmed = address.trim();
  if (EVM_CHAINS.includes(chain)) {
    if (!EVM_ADDRESS.test(trimmed)) {
      throw new EarnRegistryError('INVALID_ADDRESS', `Not a valid EVM address on ${chain}: ${address}`);
    }
    return trimmed.toLowerCase();
  }
  if (chain === 'stellar') {
    if (!STELLAR_CONTRACT.test(trimmed)) {
      throw new EarnRegistryError('INVALID_ADDRESS', `Not a valid Stellar contract id: ${address}`);
    }
    return trimmed.toUpperCase();
  }
  if (!SOLANA_ADDRESS.test(trimmed)) {
    throw new EarnRegistryError('INVALID_ADDRESS', `Not a valid Solana address: ${address}`);
  }
  return trimmed;
}

export interface VaultLookup {
  chain: EarnChain;
  protocol: EarnProtocol;
  asset: EarnAsset;
  address: string;
}

/** Registry entry for a concrete vault, or `undefined` when not allowlisted. */
export function findRegistryEntry(lookup: VaultLookup): VaultRegistryEntry | undefined {
  const address = normalizeVaultAddress(lookup.chain, lookup.address);
  return VERIFIED_VAULTS.find(
    (entry) =>
      entry.chain === lookup.chain &&
      entry.protocol === lookup.protocol &&
      entry.asset === lookup.asset &&
      normalizeVaultAddress(entry.chain, entry.vaultAddress) === address,
  );
}

export function getRegistryEntry(vaultId: string): VaultRegistryEntry | undefined {
  return VERIFIED_VAULTS.find((entry) => entry.id === vaultId);
}

/**
 * Gate every transaction: a vault must be on the allowlist and its protocol must
 * support that chain and asset. Throws `EarnRegistryError` otherwise.
 */
export function assertAllowedVault(lookup: VaultLookup): VaultRegistryEntry {
  if (!PROTOCOL_CHAINS[lookup.protocol]?.includes(lookup.chain)) {
    throw new EarnRegistryError(
      'UNSUPPORTED_PROTOCOL',
      `Protocol ${lookup.protocol} is not supported on ${lookup.chain}`,
    );
  }
  if (!PROTOCOL_ASSETS[lookup.protocol]?.includes(lookup.asset)) {
    throw new EarnRegistryError(
      'UNSUPPORTED_ASSET',
      `Protocol ${lookup.protocol} does not serve ${lookup.asset}`,
    );
  }
  const entry = findRegistryEntry(lookup);
  if (!entry) {
    throw new EarnRegistryError(
      'UNKNOWN_VAULT',
      `Vault ${lookup.address} (${lookup.protocol}/${lookup.asset} on ${lookup.chain}) is not on the verified allowlist`,
    );
  }
  return entry;
}

/**
 * Pure integrity check used by the test suite. Returns human-readable errors;
 * an empty array means the registry and the re-verification manifest agree.
 */
export function validateRegistry(
  entries: readonly VaultRegistryEntry[],
  manifest: Readonly<Record<string, VerifiedAddressRecord>>,
): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const vaultKeys = new Set<string>();

  for (const entry of entries) {
    if (ids.has(entry.id)) errors.push(`Duplicate vault id: ${entry.id}`);
    ids.add(entry.id);

    if (!entry.depositCap || entry.depositCap <= 0) {
      errors.push(`Vault ${entry.id} has a non-positive deposit cap`);
    }
    if (!PROTOCOL_CHAINS[entry.protocol]?.includes(entry.chain)) {
      errors.push(`Vault ${entry.id} pairs ${entry.protocol} with unsupported chain ${entry.chain}`);
    }
    if (!PROTOCOL_ASSETS[entry.protocol]?.includes(entry.asset)) {
      errors.push(`Vault ${entry.id} pairs ${entry.protocol} with unsupported asset ${entry.asset}`);
    }
    if (!/^https:\/\//.test(entry.verification.sourceUrl)) {
      errors.push(`Vault ${entry.id} has a non-HTTPS verification source`);
    }
    if (Number.isNaN(Date.parse(entry.verification.verifiedAt))) {
      errors.push(`Vault ${entry.id} has an invalid verification date`);
    }

    let address: string;
    try {
      address = normalizeVaultAddress(entry.chain, entry.vaultAddress);
    } catch (error) {
      errors.push(`Vault ${entry.id}: ${(error as Error).message}`);
      continue;
    }

    const vaultKey = `${entry.chain}|${entry.protocol}|${entry.asset}|${address}`;
    if (vaultKeys.has(vaultKey)) {
      errors.push(`Duplicate vault address for ${vaultKey}`);
    }
    vaultKeys.add(vaultKey);

    const record = manifest[entry.id];
    if (!record) {
      errors.push(`Vault ${entry.id} is missing a verification record`);
      continue;
    }
    if (record.chain !== entry.chain) {
      errors.push(`Vault ${entry.id} chain changed without re-verification`);
    }
    if (record.protocol !== entry.protocol) {
      errors.push(`Vault ${entry.id} protocol changed without re-verification`);
    }
    if (record.asset !== entry.asset) {
      errors.push(`Vault ${entry.id} asset changed without re-verification`);
    }
    if (record.sourceUrl !== entry.verification.sourceUrl) {
      errors.push(`Vault ${entry.id} verification source changed without re-verification`);
    }
    if (record.verifiedAt !== entry.verification.verifiedAt) {
      errors.push(`Vault ${entry.id} verification date changed without re-verification`);
    }

    try {
      const recordedAddress = normalizeVaultAddress(record.chain, record.address);
      if (recordedAddress !== address) {
        errors.push(
          `Vault ${entry.id} address changed to ${address} without re-verification (manifest records ${recordedAddress})`,
        );
      }
    } catch (error) {
      errors.push(`Vault ${entry.id} manifest address is invalid: ${(error as Error).message}`);
    }
  }

  for (const id of Object.keys(manifest)) {
    if (!ids.has(id)) errors.push(`Verification record ${id} has no matching vault`);
  }

  return errors;
}

/** Throws when the shipped registry is inconsistent. Intended for tests/boot. */
export function assertRegistryIntegrity(): void {
  const errors = validateRegistry(VERIFIED_VAULTS, VERIFIED_ADDRESS_MANIFEST);
  if (errors.length > 0) {
    throw new EarnRegistryError('REGISTRY_INTEGRITY', errors.join('; '));
  }
}
