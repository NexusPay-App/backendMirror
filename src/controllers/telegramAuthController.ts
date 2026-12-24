import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { User } from '../models/models';
import { UserOptimizationService } from '../services/userOptimizationService';
import { issueSession } from '../services/sessions';
import { registerVerifiedSession } from '../middleware/strictAuthMiddleware';
import { standardResponse } from '../services/utils';
import { verifyTelegramInitData } from '../services/telegramAuth';
import crypto from 'crypto';

// In-memory store for one-time codes used by the external-browser Google flow.
const pendingCodes = new Map<string, { userId: string; expires: number }>();
function storeCode(userId: string): string {
  const code = crypto.randomUUID();
  pendingCodes.set(code, { userId, expires: Date.now() + 5 * 60 * 1000 });
  return code;
}
function takeCode(code: string): string | null {
  const entry = pendingCodes.get(code);
  if (!entry) return null;
  pendingCodes.delete(code);
  if (entry.expires < Date.now()) return null;
  return entry.userId;
}

function userPayload(user: any, isNewUser = false) {
  return {
    sessionActive: true,
    user: {
      id: user._id,
      name: user.name,
      username: user.username,
      email: user.email,
      phoneNumber: user.phoneNumber,
      walletAddress: user.walletAddress,
      role: user.role,
      isVerified: user.isVerified,
      isPhoneVerified: user.isPhoneVerified,
      isEmailVerified: user.isEmailVerified,
      authMethods: user.authMethods,
      hasPassword: !!user.password,
      hasPasskey: !!user.password,
      hasPhoneNumber: !!user.phoneNumber,
      isNewUser,
    },
  };
}

// Status check: is this Telegram identity already linked to an app user?
export const telegramAuth = async (req: Request, res: Response) => {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      return res.status(503).json(standardResponse(false, 'Telegram is not configured on this server.', null, { code: 'TELEGRAM_NOT_CONFIGURED' }));
    }
    const initData = typeof req.body?.initData === 'string' ? req.body.initData : '';
    if (!initData) {
      return res.status(400).json(standardResponse(false, 'initData is required.', null, { code: 'MISSING_INIT_DATA' }));
    }
    let verified;
    try {
      verified = verifyTelegramInitData(initData, botToken);
    } catch (err) {
      return res.status(401).json(standardResponse(false, 'Invalid Telegram data.', null, { code: (err as Error).message }));
    }
    const tg = verified.user;
    const telegramId = String(tg.id);

    const user = await User.findOne({ telegramId });
    if (user) {
      // Linked: require PIN/passkey verification before issuing a session.
      return res.json(standardResponse(true, 'Telegram account linked. Verification required.', {
        status: 'linked',
        requiresVerification: true,
        telegramUsername: user.telegramUsername || tg.username,
      }));
    }
    // Unlinked: frontend shows new-account vs link-existing choice.
    return res.json(standardResponse(true, 'Telegram account not linked.', {
      status: 'unlinked',
      requiresChoice: true,
      telegramUsername: tg.username,
    }));
  } catch (error) {
    console.error('Error in telegramAuth:', error);
    return res.status(500).json(standardResponse(false, 'Telegram authentication failed.'));
  }
};

// Create a new app account from a Telegram identity (new user path).
export const telegramCreate = async (req: Request, res: Response) => {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      return res.status(503).json(standardResponse(false, 'Telegram is not configured on this server.', null, { code: 'TELEGRAM_NOT_CONFIGURED' }));
    }
    const initData = typeof req.body?.initData === 'string' ? req.body.initData : '';
    if (!initData) {
      return res.status(400).json(standardResponse(false, 'initData is required.', null, { code: 'MISSING_INIT_DATA' }));
    }
    let verified;
    try {
      verified = verifyTelegramInitData(initData, botToken);
    } catch (err) {
      return res.status(401).json(standardResponse(false, 'Invalid Telegram data.', null, { code: (err as Error).message }));
    }
    const tg = verified.user;
    const telegramId = String(tg.id);

    // If already linked, do not create a duplicate.
    const existing = await User.findOne({ telegramId });
    if (existing) {
      return res.status(409).json(standardResponse(false, 'This Telegram account is already linked.', null, { code: 'ALREADY_LINKED' }));
    }

    const name = [tg.first_name, tg.last_name].filter(Boolean).join(' ').trim() || tg.username || `tg_${tg.id}`;
    const rawHandle = String(tg.username || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
    const handle = rawHandle.slice(0, 20);
    let username: string | undefined;
    if (/^[a-z0-9.]{3,20}$/.test(handle)) {
      const taken = await User.findOne({ username: handle });
      if (!taken) username = handle;
    }

    const newUser = await UserOptimizationService.createPersonalAccount({
      name,
      authMethods: ['telegram'],
      telegramId,
      telegramUsername: tg.username,
    });
    if (username) newUser.username = username;
    await newUser.save();

    const token = await issueSession(req, res, newUser, 'telegram');
    await registerVerifiedSession(token, String(newUser._id));

    return res.json(standardResponse(true, 'Telegram sign in successful', userPayload(newUser, true)));
  } catch (error) {
    console.error('Error in telegramCreate:', error);
    return res.status(500).json(standardResponse(false, 'Telegram authentication failed.'));
  }
};

// Verify a linked account with its PIN before issuing a session.
export const telegramVerify = async (req: Request, res: Response) => {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      return res.status(503).json(standardResponse(false, 'Telegram is not configured on this server.', null, { code: 'TELEGRAM_NOT_CONFIGURED' }));
    }
    const initData = typeof req.body?.initData === 'string' ? req.body.initData : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
    if (!initData) {
      return res.status(400).json(standardResponse(false, 'initData is required.', null, { code: 'MISSING_INIT_DATA' }));
    }
    if (!pin || !/^\d{6}$/.test(pin)) {
      return res.status(400).json(standardResponse(false, 'A 6-digit PIN is required.', null, { code: 'INVALID_PIN' }));
    }
    let verified;
    try {
      verified = verifyTelegramInitData(initData, botToken);
    } catch (err) {
      return res.status(401).json(standardResponse(false, 'Invalid Telegram data.', null, { code: (err as Error).message }));
    }
    const tg = verified.user;
    const telegramId = String(tg.id);

    const user = await User.findOne({ telegramId });
    if (!user) {
      return res.status(404).json(standardResponse(false, 'No account linked to this Telegram identity.', null, { code: 'NOT_LINKED' }));
    }
    if (user.status && user.status !== 'active') {
      return res.status(403).json(standardResponse(false, 'This account is suspended.', null, { code: 'ACCOUNT_SUSPENDED' }));
    }
    if (!user.password) {
      return res.status(400).json(standardResponse(false, 'This account has no PIN. Set a PIN or use Google to sign in.', null, { code: 'NO_PIN' }));
    }
    const ok = await bcrypt.compare(pin, user.password);
    if (!ok) {
      return res.status(401).json(standardResponse(false, 'Incorrect PIN.', null, { code: 'INVALID_PIN' }));
    }

    user.lastLogin = new Date();
    if (tg.username && user.telegramUsername !== tg.username) {
      user.telegramUsername = tg.username;
    }
    await user.save();

    const token = await issueSession(req, res, user, 'telegram');
    await registerVerifiedSession(token, String(user._id));

    return res.json(standardResponse(true, 'Telegram sign in successful', userPayload(user, false)));
  } catch (error) {
    console.error('Error in telegramVerify:', error);
    return res.status(500).json(standardResponse(false, 'Telegram authentication failed.'));
  }
};

// Link an existing app account to a Telegram identity (existing-account path).
export const linkTelegramAccount = async (req: Request, res: Response) => {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      return res.status(503).json(standardResponse(false, 'Telegram is not configured on this server.', null, { code: 'TELEGRAM_NOT_CONFIGURED' }));
    }
    const initData = typeof req.body?.initData === 'string' ? req.body.initData : '';
    if (!initData) {
      return res.status(400).json(standardResponse(false, 'initData is required.', null, { code: 'MISSING_INIT_DATA' }));
    }
    let verified;
    try {
      verified = verifyTelegramInitData(initData, botToken);
    } catch (err) {
      return res.status(401).json(standardResponse(false, 'Invalid Telegram data.', null, { code: (err as Error).message }));
    }
    const tg = verified.user;
    const telegramId = String(tg.id);

    // Verify ownership of the existing account: PIN or Google token.
    const googleToken = typeof req.body?.googleToken === 'string' ? req.body.googleToken : '';
    const identifier = typeof req.body?.identifier === 'string' ? req.body.identifier.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    let user: any = null;
    let googleUser: any = null;
    if (googleToken) {
      try {
        const { verifyGoogleToken } = await import('../services/googleAuth.js');
        googleUser = await verifyGoogleToken(googleToken);
        user = await User.findOne({ googleId: googleUser.id });
        // If no user with this Google ID but an account exists with the same email,
        // do not auto-create; let the user link via PIN instead.
        if (!user) {
          const emailOwner = await User.findOne({ email: String(googleUser.email || '').toLowerCase() });
          if (emailOwner) {
            return res.status(401).json(standardResponse(false, 'An account with this email already exists. Sign in with your PIN, then link Google in account settings.', null, { code: 'VERIFICATION_FAILED' }));
          }
          // New Google user: create a personal account, then link Telegram.
          user = await UserOptimizationService.createPersonalAccount({
            email: googleUser.email,
            googleId: googleUser.id,
            name: googleUser.name,
            authMethods: ['google'],
          });
        }
      } catch {
        user = null;
        googleUser = null;
      }
    } else if (identifier && password) {
      const candidate = await User.findOne({
        $or: [{ email: identifier.toLowerCase() }, { username: identifier.toLowerCase() }],
      });
      if (candidate && candidate.password) {
        const ok = await bcrypt.compare(password, candidate.password);
        if (ok) user = candidate;
      }
    }

    if (!user) {
      return res.status(401).json(standardResponse(false, 'Could not verify your account. Check your credentials.', null, { code: 'VERIFICATION_FAILED' }));
    }

    // Telegram identity must not already be linked to a different user.
    const existingTg = await User.findOne({ telegramId });
    if (existingTg && String(existingTg._id) !== String(user._id)) {
      return res.status(409).json(standardResponse(false, 'This Telegram account is already linked to another user.', null, { code: 'TELEGRAM_LINKED' }));
    }

    user.telegramId = telegramId;
    user.telegramUsername = tg.username;
    if (!user.authMethods.includes('telegram')) user.authMethods.push('telegram');
    // Use the Telegram handle as the app username when not already set.
    if (!user.username) {
      const rawHandle = String(tg.username || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
      const handle = rawHandle.slice(0, 20);
      if (/^[a-z0-9.]{3,20}$/.test(handle)) {
        const taken = await User.findOne({ username: handle, _id: { $ne: user._id } });
        if (!taken) user.username = handle;
      }
    }
    await user.save();

    const token = await issueSession(req, res, user, 'telegram');
    await registerVerifiedSession(token, String(user._id));

    const payload: any = userPayload(user, false);
    if (req.body?.external === true) {
      const code = storeCode(String(user._id));
      payload.code = code;
      // Bridge the session back into the Telegram Mini App without relying on a
      // Main Mini App deep link: send the user a message with an inline button
      // that opens the Mini App with the one-time code in the URL.
      try {
        const botToken = process.env.TELEGRAM_BOT_TOKEN;
        const appUrl = (process.env.APP_URL || process.env.FRONTEND_URL || 'https://app.nexuspayapp.xyz').replace(/\/$/, '');
        if (botToken) {
          const buttonUrl = `${appUrl}/?code=${encodeURIComponent(code)}`;
          await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: telegramId,
              text: 'Your Google sign-in is complete. Tap the button below to return to NexusPay.',
              reply_markup: { inline_keyboard: [[{ text: 'Open NexusPay', web_app: { url: buttonUrl } }] ] },
            }),
          });
        }
      } catch (e) {
        console.error('Failed to send Telegram bridge message:', e);
      }
    }
    return res.json(standardResponse(true, 'Telegram account linked successfully.', payload));
  } catch (error) {
    console.error('Error in linkTelegramAccount:', error);
    return res.status(500).json(standardResponse(false, 'Failed to link Telegram account.'));
  }
};

// Exchange a one-time code (issued by the external-browser Google flow) for a session.
export const telegramExchange = async (req: Request, res: Response) => {
  try {
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    if (!code) {
      return res.status(400).json(standardResponse(false, 'Code is required.', null, { code: 'MISSING_CODE' }));
    }
    const userId = takeCode(code);
    if (!userId) {
      return res.status(401).json(standardResponse(false, 'Invalid or expired code.', null, { code: 'INVALID_CODE' }));
    }
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json(standardResponse(false, 'Account not found.', null, { code: 'NOT_FOUND' }));
    }
    const token = await issueSession(req, res, user, 'telegram');
    await registerVerifiedSession(token, String(user._id));
    return res.json(standardResponse(true, 'Telegram sign in successful', userPayload(user, false)));
  } catch (error) {
    console.error('Error in telegramExchange:', error);
    return res.status(500).json(standardResponse(false, 'Telegram authentication failed.'));
  }
};
