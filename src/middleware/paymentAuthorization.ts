import type { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import { verifyPaymentApproval } from "../services/passkeyPaymentAuthorization";

type PaymentKind = "send" | "merchant";
type Denial = { status: number; code: string; message: string };

const INVALID_APPROVAL: Denial = {
  status: 401,
  code: "PAYMENT_AUTH_INVALID",
  message:
    "Passkey approval expired or does not match this payment. Review and confirm again.",
};
const AUTH_REQUIRED: Denial = {
  status: 401,
  code: "PAYMENT_AUTH_REQUIRED",
  message: "Confirm this payment with your password or passkey.",
};
const APPROVAL_UNAVAILABLE: Denial = {
  status: 503,
  code: "PAYMENT_AUTH_UNAVAILABLE",
  message:
    "Passkey approval is temporarily unavailable. Confirm with your password and try again.",
};

async function hasValidPassword(req: Request) {
  return (
    typeof req.body.password === "string" &&
    !!req.user?.password &&
    (await bcrypt.compare(req.body.password, req.user.password))
  );
}

function deny(res: Response, { status, code, message }: Denial) {
  res.status(status).json({ success: false, error: { code, message } });
}

/**
 * Confirm a debit with the transaction-bound passkey approval, falling back to
 * the account password. Returns null when authorized, otherwise the denial the
 * caller must send.
 */
async function confirmPayment(
  req: Request,
  res: Response,
  kind: PaymentKind | undefined,
  network?: string,
): Promise<Denial | null> {
  if (!req.body.passkeyApproval)
    return (await hasValidPassword(req)) ? null : AUTH_REQUIRED;
  if (!kind) return INVALID_APPROVAL;
  let authorization;
  try {
    authorization = await verifyPaymentApproval(req, kind, network);
  } catch (error) {
    // Security storage (or an unexpected verifier fault) is an availability
    // problem, not a bad approval: never turn it into a generic 500.
    console.error("Passkey approval unavailable", {
      requestId: res.locals.requestId,
      errorType: error instanceof Error ? error.name : "Error",
    });
    return APPROVAL_UNAVAILABLE;
  }
  if (!authorization) return INVALID_APPROVAL;
  res.locals.transactionRecipientAddress = authorization.recipientAddress;
  res.locals.transactionAuthorizedBy = "passkey";
  return null;
}

/** Bind every debit to the authenticated account; client-supplied identity is not authority. */
export async function authorizePayment(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const user = req.user;
  if (
    !user ||
    typeof req.body.senderAddress !== "string" ||
    req.body.senderAddress.toLowerCase() !== user.walletAddress?.toLowerCase()
  )
    return res.status(403).json({
      success: false,
      error: {
        code: "SENDER_MISMATCH",
        message: "Sender must match your authenticated wallet",
      },
    });
  const denial = await confirmPayment(
    req,
    res,
    res.locals?.paymentKind as PaymentKind | undefined,
  );
  if (denial) return deny(res, denial);
  next();
}

export async function authorizeBotPayment(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const denial = await confirmPayment(
    req,
    res,
    req.body.merchantId ? "merchant" : "send",
    String(res.locals.network),
  );
  if (denial) return deny(res, denial);
  next();
}
