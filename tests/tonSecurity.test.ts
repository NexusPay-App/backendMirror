import { Address } from '@ton/core';
import { formatTonAddress, parseTonAddress, sanitizeTonMemo } from '../src/services/tonAddress';

// Whitelisted mainnet USDT jetton master, used only as a valid address fixture.
const VALID = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';

describe('TON address validation', () => {
  test('accepts a checksum-valid mainnet friendly address', () => {
    const parsed = parseTonAddress(VALID, 'mainnet');
    expect(parsed.raw).toBe(Address.parse(VALID).toRawString());
    expect(parsed.address.workChain).toBe(0);
    expect(parsed.testOnly).toBe(false);
  });

  test('accepts a raw workchain address', () => {
    const raw = Address.parse(VALID).toRawString();
    expect(parseTonAddress(raw, 'mainnet').raw).toBe(raw);
  });

  test('rejects a corrupted checksum', () => {
    const corrupted = VALID.slice(0, -1) + (VALID.endsWith('A') ? 'B' : 'A');
    expect(() => parseTonAddress(corrupted, 'mainnet')).toThrow(
      expect.objectContaining({ code: 'INVALID_ADDRESS' }),
    );
  });

  test('rejects a testnet address on mainnet', () => {
    const testnet = Address.parse(VALID).toString({ testOnly: true, bounceable: true });
    expect(() => parseTonAddress(testnet, 'mainnet')).toThrow(
      expect.objectContaining({ code: 'WRONG_NETWORK' }),
    );
  });

  test('rejects a mainnet address on testnet', () => {
    expect(() => parseTonAddress(VALID, 'testnet')).toThrow(
      expect.objectContaining({ code: 'WRONG_NETWORK' }),
    );
  });

  test('rejects an EVM address before any network call', () => {
    expect(() => parseTonAddress('0x1111111111111111111111111111111111111111', 'mainnet')).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_ADDRESS' }),
    );
  });

  test('deposit form is non-bounceable and round-trips', () => {
    const raw = Address.parse(VALID).toRawString();
    const friendly = formatTonAddress(raw, 'mainnet', { bounceable: false });
    expect(friendly.startsWith('UQ')).toBe(true);
    expect(parseTonAddress(friendly, 'mainnet').raw).toBe(raw);
  });
});

describe('TON memo', () => {
  test('strips control characters and trims', () => {
    expect(sanitizeTonMemo('  hello\u0000\u001fworld  ')).toBe('helloworld');
  });

  test('rejects an oversized memo', () => {
    expect(() => sanitizeTonMemo('a'.repeat(121))).toThrow(
      expect.objectContaining({ code: 'INVALID_MEMO' }),
    );
  });

  test('treats a blank memo as absent', () => {
    expect(sanitizeTonMemo('   ')).toBeUndefined();
  });
});
