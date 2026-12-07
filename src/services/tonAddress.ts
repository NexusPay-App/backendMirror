import { Address } from '@ton/core';
import type { TonNetwork } from '../config/ton';
import { TonPaymentError } from './tonErrors';

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const RAW_ADDRESS = /^-?\d+:[0-9a-fA-F]{64}$/;
const MAX_MEMO_LENGTH = 120;

export interface ParsedTonAddress {
  address: Address;
  raw: string;
  bounceable: boolean;
  testOnly: boolean;
}

/**
 * Parse and validate a TON recipient.
 *
 * Friendly addresses carry a CRC16 checksum, a bounce flag and a testnet flag;
 * `Address.parseFriendly` rejects a corrupted checksum. We additionally enforce
 * the workchain and that the network byte matches the selected network, so a
 * testnet address can never be paid on mainnet (or the reverse).
 */
export function parseTonAddress(value: unknown, network: TonNetwork): ParsedTonAddress {
  if (typeof value !== 'string' || !value.trim())
    throw new TonPaymentError('INVALID_ADDRESS', 'Enter a valid TON address.');
  const input = value.trim();

  if (EVM_ADDRESS.test(input))
    throw new TonPaymentError(
      'UNSUPPORTED_ADDRESS',
      'That is an EVM address. Enter a TON address instead.',
    );

  let address: Address;
  let bounceable: boolean;
  let testOnly: boolean;

  try {
    if (RAW_ADDRESS.test(input)) {
      address = Address.parseRaw(input);
      bounceable = false;
      testOnly = network === 'testnet';
    } else if (Address.isFriendly(input)) {
      const parsed = Address.parseFriendly(input);
      address = parsed.address;
      bounceable = parsed.isBounceable;
      testOnly = parsed.isTestOnly;
    } else {
      throw new Error('not a TON address');
    }
  } catch {
    throw new TonPaymentError(
      'INVALID_ADDRESS',
      'That TON address is not valid. Check it and try again.',
    );
  }

  if (address.workChain !== 0 && address.workChain !== -1)
    throw new TonPaymentError('INVALID_ADDRESS', 'Unsupported TON workchain.');
  if (network === 'mainnet' && testOnly)
    throw new TonPaymentError(
      'WRONG_NETWORK',
      'This is a TON testnet address. Use a mainnet address.',
    );
  if (network === 'testnet' && !testOnly)
    throw new TonPaymentError(
      'WRONG_NETWORK',
      'This is a TON mainnet address. Use a testnet address.',
    );

  return { address, raw: address.toRawString(), bounceable, testOnly };
}

/** Deterministic friendly form. Deposits always render non-bounceable. */
export function formatTonAddress(
  raw: string,
  network: TonNetwork,
  options: { bounceable: boolean },
): string {
  return Address.parseRaw(raw).toString({
    bounceable: options.bounceable,
    testOnly: network === 'testnet',
    urlSafe: true,
  });
}

/**
 * Mutable text that a sender attaches to a transfer. Treat it as untrusted
 * input: strip control characters, cap the length and never render it unescaped.
 */
export function sanitizeTonMemo(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string')
    throw new TonPaymentError('INVALID_MEMO', 'Memo must be text.');
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return undefined;
  if ([...cleaned].length > MAX_MEMO_LENGTH)
    throw new TonPaymentError(
      'INVALID_MEMO',
      `Memo must be ${MAX_MEMO_LENGTH} characters or fewer.`,
    );
  return cleaned;
}
