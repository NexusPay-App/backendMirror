import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { User } from '../models/models';
import { UserOptimizationService } from '../services/userOptimizationService';
import { issueSession } from '../services/sessions';
import { registerVerifiedSession } from '../middleware/strictAuthMiddleware';
import { standardResponse } from '../services/utils';
import { verifyTelegramInitData } from '../services/telegramAuth';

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
    const newUser = await UserOptimizationService.createPersonalAccount({
      name,
      authMethods: ['telegram'],
    });
    newUser.telegramId = telegramId;
    newUser.telegramUsername = tg.username;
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
    if (!req.user) {
      return res.status(401).json(standardResponse(false, 'Authentication required.', null, { code: 'AUTH_REQUIRED' }));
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

    // Telegram identity must not already be linked to another user.
    const existingTg = await User.findOne({ telegramId, _id: { $ne: req.user._id } });
    if (existingTg) {
      return res.status(409).json(standardResponse(false, 'This Telegram account is already linked to another user.', null, { code: 'TELEGRAM_LINKED' }));
    }

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json(standardResponse(false, 'User not found.', null, { code: 'USER_NOT_FOUND' }));
    }

    // Verify ownership of the existing account: PIN or Google token.
    const googleToken = typeof req.body?.googleToken === 'string' ? req.body.googleToken : '';
    const identifier = typeof req.body?.identifier === 'string' ? req.body.identifier.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    let verifiedOwner = false;
    if (googleToken) {
      // Reuse google auth verification if available
      try {
        const { verifyGoogleToken } = await import('../services/googleAuth.js');
        const g = await verifyGoogleToken(googleToken);
        verifiedOwner = !!user.googleId && g.id === user.googleId;
      } catch {
        verifiedOwner = false;
      }
    } else if (identifier && password) {
      const candidate = await User.findOne({
        $or: [{ email: identifier.toLowerCase() }, { username: identifier.toLowerCase() }],
      });
      if (candidate && String(candidate._id) === String(user._id) && candidate.password) {
        verifiedOwner = await bcrypt.compare(password, candidate.password);
      }
    }

    if (!verifiedOwner) {
      return res.status(401).json(standardResponse(false, 'Could not verify your account. Check your credentials.', null, { code: 'VERIFICATION_FAILED' }));
    }

    user.telegramId = telegramId;
    user.telegramUsername = tg.username;
    if (!user.authMethods.includes('telegram')) user.authMethods.push('telegram');
    await user.save();

    const token = await issueSession(req, res, user, 'telegram');
    await registerVerifiedSession(token, String(user._id));

    return res.json(standardResponse(true, 'Telegram account linked successfully.', userPayload(user, false)));
  } catch (error) {
    console.error('Error in linkTelegramAccount:', error);
    return res.status(500).json(standardResponse(false, 'Failed to link Telegram account.'));
  }
};