import type { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';

/**
 * TON debits require a fresh account-password confirmation. Passkey approval
 * binds an EVM recipient, so it is deliberately not reused here; the TON
 * equivalent ships with the client phase rather than weakening this check.
 */
export async function authorizeTonPayment(req: Request, res: Response, next: NextFunction) {
  const valid =
    typeof req.body?.password === 'string' &&
    !!req.user?.password &&
    (await bcrypt.compare(req.body.password, req.user.password));
  if (!valid)
    return void res.status(401).json({
      success: false,
      error: {
        code: 'PAYMENT_AUTH_REQUIRED',
        message: 'Confirm this payment with your password.',
      },
    });
  next();
}
