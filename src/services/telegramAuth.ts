import crypto from 'node:crypto';

export interface TelegramUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  is_premium?: boolean;
}

export interface VerifiedTelegramInitData {
  user: TelegramUser;
  authDate: number;
  queryId?: string;
  hash: string;
}

/**
 * Verify the initData string sent by a Telegram Mini App.
 * Returns the parsed user on success, throws on failure.
 * See https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyTelegramInitData(initData: string, botToken: string): VerifiedTelegramInitData {
  if (!initData || typeof initData !== 'string') throw new Error('MISSING_INIT_DATA');
  if (!botToken) throw new Error('TELEGRAM_NOT_CONFIGURED');

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) throw new Error('MISSING_HASH');
  params.delete('hash');

  // Build the data-check string: sorted key=value pairs joined by \n
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  // secret_key = HMAC_SHA256(bot_token, "WebAppData"); hmac = HMAC_SHA256(secret_key, data_check_string)
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hmac = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  // Constant-time compare
  const a = Buffer.from(hmac, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('INVALID_INIT_DATA_SIGNATURE');
  }

  // Parse user
  const userRaw = params.get('user');
  if (!userRaw) throw new Error('MISSING_USER');
  let user: TelegramUser;
  try {
    user = JSON.parse(userRaw);
  } catch {
    throw new Error('INVALID_USER_JSON');
  }
  if (!user || typeof user.id !== 'number') throw new Error('INVALID_USER');

  const authDate = Number(params.get('auth_date') || '0');
  // Reject stale initData older than 24h
  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    throw new Error('STALE_INIT_DATA');
  }

  return {
    user,
    authDate,
    queryId: params.get('query_id') || undefined,
    hash,
  };
}
