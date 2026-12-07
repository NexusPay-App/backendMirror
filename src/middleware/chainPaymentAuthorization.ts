import type { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import { verifyPaymentApproval } from "../services/passkeyPaymentAuthorization";

/**
 * Non-EVM debits require a fresh confirmation: either a transaction-bound
 * passkey approval or the account password. Stellar and Solana are Ed25519
 * chains whose transfers are not covered by the EVM approval path, so they
 * verify the same signed terms here with their own chain/network key.
 */
export async function authorizeChainPayment(req: Request, res: Response, next: NextFunction) {
  if (req.body?.passkeyApproval) {
    // The transfer body uses `asset`; the approval digest was created with
    // `tokenSymbol`, so normalize before verifying the same terms.
    if (!req.body.tokenSymbol && typeof req.body.asset === "string")
      req.body.tokenSymbol = req.body.asset;
    let authorization;
    try {
      authorization = await verifyPaymentApproval(
        req,
        "send",
        `${res.locals.chain}:${res.locals.network}`,
      );
    } catch (error) {
      console.error("Chain passkey approval unavailable", {
        requestId: res.locals.requestId,
        errorType: error instanceof Error ? error.name : "Error",
      });
      return void res.status(503).json({
        success: false,
        error: {
          code: "PAYMENT_AUTH_UNAVAILABLE",
          message:
            "Passkey approval is temporarily unavailable. Confirm with your password and try again.",
        },
      });
    }
    if (!authorization)
      return void res.status(401).json({
        success: false,
        error: {
          code: "PAYMENT_AUTH_INVALID",
          message:
            "Passkey approval expired or does not match this payment. Review and confirm again.",
        },
      });
    res.locals.transactionRecipientAddress = authorization.recipientAddress;
    res.locals.transactionAuthorizedBy = "passkey";
    return next();
  }

  const valid =
    typeof req.body?.password === "string" &&
    !!req.user?.password &&
    (await bcrypt.compare(req.body.password, req.user.password));
  if (!valid)
    return void res.status(401).json({
      success: false,
      error: {
        code: "PAYMENT_AUTH_REQUIRED",
        message: "Confirm this payment with your password or passkey.",
      },
    });
  res.locals.transactionAuthorizedBy = "password";
  next();
}
