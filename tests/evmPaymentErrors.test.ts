import { evmPaymentError, EvmPaymentError } from '../src/services/evmPaymentErrors';

test('passes through typed payment errors unchanged', () => {
  const original = new EvmPaymentError('INSUFFICIENT_GAS', 'fund it', 400);
  expect(evmPaymentError(original, 'base')).toBe(original);
});

test('maps signing migration required', () => {
  const failure = evmPaymentError(Object.assign(new Error('paused'), { code: 'SIGNING_MIGRATION_REQUIRED' }), 'base');
  expect(failure).toMatchObject({ code: 'SIGNING_MIGRATION_REQUIRED', status: 503 });
});

test('maps wallet-key custody failures without echoing internals', () => {
  for (const text of [
    'Legacy plaintext wallet key access is disabled pending migration',
    'Wallet decryption key is not configured',
    'WALLET_KEY_ENCRYPTION_KEY must be 32 bytes encoded as hex',
  ]) {
    const failure = evmPaymentError(new Error(text), 'base');
    expect(failure).toMatchObject({ code: 'WALLET_KEY_UNAVAILABLE', status: 503 });
    expect(failure.message).not.toContain('enc:v1');
  }
});

test('maps provider auth failures without leaking secrets', () => {
  const failure = evmPaymentError(new Error('401 Mainnets not enabled; secret-key=secret'), 'Base');
  expect(failure).toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE', status: 503 });
  expect(failure.message).not.toContain('secret');
  expect(evmPaymentError(new Error('Status: 403\nCode: UNKNOWN'), 'base').code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
  // Unclassified text is only shown as a sanitized excerpt (no URLs/keys).
  const unclassified = evmPaymentError(new Error('unexpected provider payload'), 'base');
  expect(unclassified.code).toBe('PAYMENT_STATUS_UNCERTAIN');
  expect(unclassified.message).toContain('unexpected provider payload');
});

test('maps AA21 prefund and ethers insufficient funds to gas guidance', () => {
  const bundler = evmPaymentError(new Error(`eth_estimateUserOperationGas error: {"code":-32500,"message":"AA21 didn't pay prefund"}\nStatus: 200\nCode: UNKNOWN`), 'base');
  expect(bundler).toMatchObject({ code: 'INSUFFICIENT_GAS' });
  expect(bundler.message).toContain('ETH on base');
  expect(evmPaymentError(new Error('insufficient funds for gas * price + value'), 'base').code).toBe('INSUFFICIENT_GAS');
  expect(evmPaymentError(new Error('AA31 paymaster deposit too low'), 'base').code).toBe('INSUFFICIENT_GAS');
  expect(evmPaymentError(new Error('AA50 out of gas'), 'base').code).toBe('INSUFFICIENT_GAS');
});

test('maps token balance and allowance failures', () => {
  expect(evmPaymentError(new Error('Insufficient token balance'), 'base').code).toBe('INSUFFICIENT_TOKEN_BALANCE');
  expect(evmPaymentError(new Error('execution reverted: ERC20: transfer amount exceeds balance'), 'base').code).toBe('INSUFFICIENT_TOKEN_BALANCE');
  expect(evmPaymentError(new Error('ERC20: transfer amount exceeds allowance'), 'base').code).toBe('INSUFFICIENT_TOKEN_BALANCE');
  expect(evmPaymentError(new Error('insufficient allowance'), 'base').code).toBe('INSUFFICIENT_TOKEN_BALANCE');
});

test('maps account mismatch', () => {
  expect(evmPaymentError(new Error('Signing account does not match the stored sender wallet'), 'base')).toMatchObject({
    code: 'ACCOUNT_MISMATCH',
    status: 409,
  });
});

test('maps client validation before submission', () => {
  expect(evmPaymentError(new Error('Amount must be a positive decimal string'), 'base')).toMatchObject({
    code: 'PAYMENT_INVALID_REQUEST',
    status: 400,
  });
  expect(evmPaymentError(new Error('Token FOO is not supported on base'), 'base').code).toBe('PAYMENT_INVALID_REQUEST');
  expect(evmPaymentError(new Error('Configured token does not match on-chain metadata'), 'base').code).toBe('PAYMENT_INVALID_REQUEST');
});

test('maps estimate-stage bundler failures to not-submitted', () => {
  const failure = evmPaymentError(
    new Error(`eth_estimateUserOperationGas error: {"code":-32603,"message":"execution reverted"}\nStatus: 200\nCode: UNKNOWN`),
    'base',
  );
  expect(failure).toMatchObject({ code: 'PAYMENT_NOT_SUBMITTED', status: 400 });
  expect(failure.message).toContain('No funds were transferred');
});

test('maps UserOp and receipt reverts to payment reverted', () => {
  expect(evmPaymentError(new Error('UserOp failed at txHash: 0xabc'), 'base')).toMatchObject({ code: 'PAYMENT_REVERTED', status: 400 });
  expect(evmPaymentError(new Error(`UserOp failed with reason: 'AA23 reverted' at txHash: 0xabc`), 'base').code).toBe('PAYMENT_REVERTED');
  expect(evmPaymentError(new Error('Token transfer reverted'), 'base').code).toBe('PAYMENT_REVERTED');
  expect(evmPaymentError(new Error('Payment reverted on Base'), 'base').code).toBe('PAYMENT_REVERTED');
  expect(evmPaymentError(new Error('AA24 invalid userOp nonce'), 'base').code).toBe('PAYMENT_REVERTED');
  expect(evmPaymentError(new Error('account not deployed'), 'base').code).toBe('PAYMENT_REVERTED');
  expect(evmPaymentError(new Error('Factory contract not deployed on chain: 8453'), 'base').code).toBe('PAYMENT_REVERTED');
});

test('maps mining timeouts and nonce races to pending confirmation guidance', () => {
  const failure = evmPaymentError(new Error('Timeout waiting for userOp to be mined on chain 8453 with UserOp hash: 0xdead'), 'base');
  expect(failure).toMatchObject({ code: 'PAYMENT_STATUS_UNCERTAIN', status: 503 });
  expect(failure.message).toContain('pending');
  expect(evmPaymentError(new Error('Transaction receipt for 0xabc not found after 100 blocks'), 'base').code).toBe('PAYMENT_STATUS_UNCERTAIN');
  expect(evmPaymentError(new Error('nonce too low'), 'base').code).toBe('PAYMENT_STATUS_UNCERTAIN');
  expect(evmPaymentError(new Error('already known'), 'base').code).toBe('PAYMENT_STATUS_UNCERTAIN');
});

test('maps transport and provider HTTP failures to network error', () => {
  expect(evmPaymentError(new Error('fetch failed'), 'base')).toMatchObject({ code: 'PAYMENT_NETWORK_ERROR', status: 503 });
  expect(evmPaymentError(new Error('connect ECONNRESET 1.2.3.4:443'), 'base').code).toBe('PAYMENT_NETWORK_ERROR');
  expect(evmPaymentError(new Error('Failed to fetch'), 'base').code).toBe('PAYMENT_NETWORK_ERROR');
  expect(evmPaymentError(new Error('Network Error'), 'base').code).toBe('PAYMENT_NETWORK_ERROR');
  expect(evmPaymentError(new Error('timeout of 30000ms exceeded'), 'base').code).toBe('PAYMENT_NETWORK_ERROR');
  expect(evmPaymentError(new Error('Request failed with status code 502'), 'base').code).toBe('PAYMENT_NETWORK_ERROR');
  expect(evmPaymentError(new Error('Cannot read properties of undefined (reading \'address\')'), 'base').code).toBe('PAYMENT_NETWORK_ERROR');
});

test('maps axios-style 400 to not-submitted', () => {
  expect(evmPaymentError(new Error('Request failed with status code 400'), 'base')).toMatchObject({
    code: 'PAYMENT_NOT_SUBMITTED',
    status: 400,
  });
});

test('reads nested cause and shortMessage fields', () => {
  const nested = Object.assign(new Error('wrapper'), {
    shortMessage: 'AA21 didn\'t pay prefund',
    cause: new Error('inner AA21 prefund failure'),
  });
  expect(evmPaymentError(nested, 'base').code).toBe('INSUFFICIENT_GAS');
});

test('unknown errors keep cautious copy with a sanitized excerpt only', () => {
  const failure = evmPaymentError(new Error('unexpected provider payload secret-value'), 'base');
  expect(failure).toMatchObject({ code: 'PAYMENT_STATUS_UNCERTAIN', status: 503 });
  expect(failure.message).toContain('Payment not confirmed:');
  expect(failure.message).toContain('secret-value');
  expect(failure.message).not.toContain('https://');
});

test('catch-all redacts URLs and long hex from the excerpt', () => {
  const failure = evmPaymentError(
    new Error('unexpected bundler reply https://mainnet.base.org/v2/abc123secretkey while calling 0x1234567890abcdef1234567890abcdef'),
    'base',
  );
  expect(failure.code).toBe('PAYMENT_STATUS_UNCERTAIN');
  expect(failure.message).not.toContain('abc123secretkey');
  expect(failure.message).not.toContain('0x1234567890abcdef1234567890abcdef');
  expect(failure.message).toContain('[url]');
});

test('empty errors keep the bare cautious catch-all', () => {
  const failure = evmPaymentError(new Error(''), 'base');
  expect(failure.message).toBe('Payment not confirmed. Check your history before retrying.');
});

test('does not misclassify ordinary numbers containing 401 or 403 substrings as provider auth', () => {
  expect(evmPaymentError(new Error('gas price 140321 gwei'), 'base').code).toBe('PAYMENT_STATUS_UNCERTAIN');
  expect(evmPaymentError(new Error('block 40123 exceeded'), 'base').code).toBe('PAYMENT_STATUS_UNCERTAIN');
});
