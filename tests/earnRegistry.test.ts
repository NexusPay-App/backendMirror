import {
  EarnRegistryError,
  VERIFIED_ADDRESS_MANIFEST,
  VERIFIED_VAULTS,
  assertAllowedVault,
  assertRegistryIntegrity,
  normalizeVaultAddress,
  validateRegistry,
} from '../src/earn';

describe('earn allowlist registry', () => {
  test('the shipped registry is internally consistent', () => {
    expect(validateRegistry(VERIFIED_VAULTS, VERIFIED_ADDRESS_MANIFEST)).toEqual([]);
    expect(() => assertRegistryIntegrity()).not.toThrow();
  });

  test('accepts a vault that is on the allowlist', () => {
    const entry = assertAllowedVault({
      chain: 'base',
      protocol: 'aave-v3',
      asset: 'USDC',
      // Lower-case input proves normalization, not string equality.
      address: '0xa238dd80c259a72e81d7e4664a9801593f98d1c5',
    });
    expect(entry.id).toBe('aave-v3-base-usdc');
  });

  test('rejects a vault address that is not on the allowlist', () => {
    expect(() =>
      assertAllowedVault({
        chain: 'base',
        protocol: 'aave-v3',
        asset: 'USDC',
        address: '0x000000000000000000000000000000000000dEaD',
      }),
    ).toThrow(EarnRegistryError);

    try {
      assertAllowedVault({
        chain: 'base',
        protocol: 'aave-v3',
        asset: 'USDC',
        address: '0x000000000000000000000000000000000000dEaD',
      });
    } catch (error) {
      expect((error as EarnRegistryError).code).toBe('UNKNOWN_VAULT');
    }
  });

  test('rejects a protocol on a chain it does not serve', () => {
    expect(() =>
      assertAllowedVault({
        chain: 'solana',
        protocol: 'aave-v3',
        asset: 'USDC',
        address: '11111111111111111111111111111111',
      }),
    ).toThrow(/not supported/);
  });

  test('fails when a registry address changes without re-verification', () => {
    const tampered = VERIFIED_VAULTS.map((entry) =>
      entry.id === 'aave-v3-base-usdc'
        ? { ...entry, vaultAddress: '0x000000000000000000000000000000000000dEaD' }
        : entry,
    );

    const errors = validateRegistry(tampered, VERIFIED_ADDRESS_MANIFEST);
    expect(errors).toEqual(
      expect.arrayContaining([expect.stringContaining('without re-verification')]),
    );
  });

  test('fails when a vault has no verification record', () => {
    const extra = [
      ...VERIFIED_VAULTS,
      {
        ...VERIFIED_VAULTS[0],
        id: 'unverified-vault',
        vaultAddress: '0x1111111111111111111111111111111111111111',
      },
    ];

    const errors = validateRegistry(extra, VERIFIED_ADDRESS_MANIFEST);
    expect(errors).toEqual(
      expect.arrayContaining([expect.stringContaining('missing a verification record')]),
    );
  });

  test('fails when a verification record is left behind', () => {
    const manifest = {
      ...VERIFIED_ADDRESS_MANIFEST,
      'stale-vault': VERIFIED_ADDRESS_MANIFEST['aave-v3-base-usdc'],
    };

    const errors = validateRegistry(VERIFIED_VAULTS, manifest);
    expect(errors).toEqual(
      expect.arrayContaining([expect.stringContaining('has no matching vault')]),
    );
  });

  test('normalizes EVM and Stellar addresses per chain family', () => {
    expect(normalizeVaultAddress('base', '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5')).toBe(
      '0xa238dd80c259a72e81d7e4664a9801593f98d1c5',
    );
    expect(normalizeVaultAddress('stellar', 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD')).toBe(
      'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD',
    );
    expect(() => normalizeVaultAddress('ethereum', 'not-an-address')).toThrow(EarnRegistryError);
  });
});
