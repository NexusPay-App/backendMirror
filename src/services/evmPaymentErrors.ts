export class EvmPaymentError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}

function collectMessage(error: unknown, depth = 0): string {
  if (!error || depth > 5) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const parts = [error.message];
    const extra = error as Error & {
      cause?: unknown;
      shortMessage?: unknown;
      details?: unknown;
      reason?: unknown;
      info?: { error?: { message?: unknown } };
      data?: { message?: unknown };
      response?: { data?: unknown; status?: unknown };
      errors?: unknown[];
    };
    if (extra.shortMessage) parts.push(String(extra.shortMessage));
    if (extra.details) parts.push(String(extra.details));
    if (extra.reason) parts.push(String(extra.reason));
    if (extra.info?.error?.message) parts.push(String(extra.info.error.message));
    if (extra.data?.message) parts.push(String(extra.data.message));
    if (extra.response?.data) parts.push(collectMessage(extra.response.data, depth + 1));
    if (Array.isArray(extra.errors)) {
      for (const item of extra.errors) parts.push(collectMessage(item, depth + 1));
    }
    if (extra.cause) parts.push(collectMessage(extra.cause, depth + 1));
    return parts.filter(Boolean).join(' | ');
  }
  if (typeof error === 'object') {
    const obj = error as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['message', 'shortMessage', 'details', 'reason', 'name']) {
      if (typeof obj[key] === 'string' && obj[key]) parts.push(obj[key] as string);
    }
    if (obj.error) parts.push(collectMessage(obj.error, depth + 1));
    if (obj.cause) parts.push(collectMessage(obj.cause, depth + 1));
    if (obj.response) parts.push(collectMessage(obj.response, depth + 1));
    if (Array.isArray(obj.errors)) {
      for (const item of obj.errors) parts.push(collectMessage(item, depth + 1));
    }
    return parts.filter(Boolean).join(' | ');
  }
  return '';
}

export function evmPaymentError(error: unknown, network: string) {
  if (error instanceof EvmPaymentError) return error;
  const message = collectMessage(error);
  const rawCode = (error as { code?: unknown } | null)?.code;
  const codeText = rawCode === undefined || rawCode === null ? '' : String(rawCode);

  if (
    codeText === 'SIGNING_MIGRATION_REQUIRED' ||
    /Signing is paused|signing is paused|LEGACY_SIGNER/i.test(message)
  ) {
    return new EvmPaymentError('SIGNING_MIGRATION_REQUIRED', 'Payments are paused until signing is activated for this deployment.', 503);
  }

  // Wallet-key custody failures (mongoose getter / encryption boundary).
  if (
    /Legacy plaintext wallet key|Wallet decryption key is not configured|WALLET_KEY_ENCRYPTION_KEY|Wallet encryption is required/i.test(message)
  ) {
    return new EvmPaymentError(
      'WALLET_KEY_UNAVAILABLE',
      'Your wallet signing key could not be read. No payment was submitted. Contact support before retrying.',
      503,
    );
  }

  if (/\b(?:401|403)\b|Status:\s*40[13]\b|mainnets not enabled|billing|unauthorized|invalid.*(?:key|client)|API key is not configured/i.test(message)) {
    return new EvmPaymentError('PAYMENT_PROVIDER_UNAVAILABLE', 'Payments on this network are temporarily unavailable. The payment provider needs configuration.', 503);
  }

  // ERC-4337 bundler: an entity (usually the account factory on first deploy)
  // lacks EntryPoint stake / unstake delay. No funds moved.
  if (
    codeText === '-32502' ||
    /entity stake\/unstake delay too low|needsStake|stake or unstake-delay too low|-32505\b/i.test(message)
  ) {
    return new EvmPaymentError(
      'PAYMENT_NOT_SUBMITTED',
      `Payment was not submitted on ${network}. The network rejected the wallet deployment step (entity stake). No funds were transferred. Try again shortly or contact support.`,
      400,
    );
  }

  if (
    /AA21|AA31|AA32|AA40|AA50|AA51|AA90|prefund|didn't pay prefund|insufficient funds|insufficient.*gas|out of gas|gas limit too low|not enough (?:ether|eth|funds) for gas|intrinsic gas too low|exceeds block gas limit|Status:\s*429\b|rate limit/i.test(message)
  ) {
    return new EvmPaymentError('INSUFFICIENT_GAS', `Your NexusPay wallet needs native ETH on ${network} for network fees. Fund the address shown on Receive on the same network.`);
  }

  if (
    /Insufficient token balance|transfer amount exceeds balance|ERC20:\s*transfer amount exceeds balance|insufficient allowance|transfer amount exceeds allowance|ERC20:\s*transfer amount exceeds allowance|exceeds allowance/i.test(message)
  ) {
    return new EvmPaymentError('INSUFFICIENT_TOKEN_BALANCE', 'Your token balance is too low for this payment.');
  }

  if (/Signing account does not match/i.test(message)) {
    return new EvmPaymentError('ACCOUNT_MISMATCH', 'This wallet needs an account configuration check before it can send payments.', 409);
  }

  // Client-side validation before any chain submission.
  if (
    /Amount must be a positive decimal string|Amount supports at most|Amount is outside the valid token range|Invalid token decimals|Send amount as a decimal string|Token .* is not supported on|Unsupported chain|Configured token does not match on-chain metadata|Native transfers require 18 decimals|Payment details are incomplete/i.test(message)
  ) {
    return new EvmPaymentError('PAYMENT_INVALID_REQUEST', 'This payment details are not valid. Review the amount and asset, then try again.', 400);
  }

  if (/eth_estimateUserOperationGas error|estimate.*(?:gas|userop).*error/i.test(message)) {
    return new EvmPaymentError('PAYMENT_NOT_SUBMITTED', `Payment was not submitted on ${network}. No funds were transferred. Check your balance and try again.`, 400);
  }

  if (
    /AA22|AA23|AA24|AA25|AA10|AA13|AA20|AA33|AA41|AA54|UserOp failed|execution reverted|reverted with reason|Token transfer reverted|Payment reverted|invalid opcode|\brevert\b|account not deployed|sender already constructed|initCode failed|Factory contract not deployed|No smart account address found|Failed to get account address with factory/i.test(message)
  ) {
    return new EvmPaymentError('PAYMENT_REVERTED', `Payment was rejected on ${network} before completing. Check your transaction history and balance before retrying.`, 400);
  }

  if (
    /Timeout waiting for userOp|receipt for .* not found after|Transaction has no transactionHash|Account deployment is taking too long|Smart account deployment not confirmed|userop timed out|Timed out waiting for transaction|nonce too low|replacement transaction underpriced|already known|transaction underpriced|invalid sender/i.test(message)
  ) {
    return new EvmPaymentError('PAYMENT_STATUS_UNCERTAIN', 'Payment status is still pending confirmation. Check your history before retrying.', 503);
  }

  if (
    /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|network request failed|aborted|AbortError|socket hang up|Failed to fetch|Network Error|timeout of \d+ms exceeded|UND_ERR|Status:\s*50\d\b|Status:\s*502\b|Status:\s*503\b|Request failed with status code 50\d|Cannot read properties of (?:undefined|null)|is not a function|is not iterable|Paymaster error|PROVIDER_CHECK_FAILED|The mainnet payment provider is unavailable|The mainnet fee response is invalid|Provider request failed/i.test(message)
  ) {
    return new EvmPaymentError('PAYMENT_NETWORK_ERROR', `Could not reach the ${network} network. No payment was confirmed. Check your history before retrying.`, 503);
  }

  if (/Request failed with status code 400|Request failed with status code 422|Request failed with status code 404|Request failed with status code 409/i.test(message)) {
    return new EvmPaymentError('PAYMENT_NOT_SUBMITTED', `Payment was not submitted on ${network}. No funds were transferred. Check your balance and try again.`, 400);
  }

  // Last resort: keep cautious copy, but surface a sanitized excerpt so support
  // can classify the failure without raw URLs, keys, or bearer material.
  const excerpt = safeExcerpt(message);
  return new EvmPaymentError(
    'PAYMENT_STATUS_UNCERTAIN',
    excerpt
      ? `Payment not confirmed: ${excerpt}. Check your history before retrying.`
      : 'Payment not confirmed. Check your history before retrying.',
    503,
  );
}

/** Strip secrets/URLs/hex blobs, then keep a short single-line clue. */
function safeExcerpt(message: string): string {
  if (!message) return '';
  const cleaned = message
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[auth]')
    .replace(/0x[a-fA-F0-9]{16,}/g, '0x…')
    .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '[redacted]' || cleaned === '[url]') return '';
  return cleaned.slice(0, 100);
}
