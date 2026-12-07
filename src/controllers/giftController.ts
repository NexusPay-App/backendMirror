import type { Request, Response } from "express";
import bcrypt from "bcryptjs";
import {
  GiftError,
  claimGift,
  createGift,
  findGiftByCode,
  lookupGift,
  toPublicView,
} from "../services/giftService";
import { getGiftAdapter, giftableNetworks } from "../services/giftChains/registry";
import { verifyPaymentApproval } from "../services/passkeyPaymentAuthorization";
import { botPaymentError } from "../services/botchainErrors";
import { User } from "../models/models";
import { Gift, type IGift } from "../models/gift";

function fail(res: Response, error: unknown, scope: string) {
  if (error instanceof GiftError)
    return res.status(error.status).json({
      success: false,
      error: { code: error.code, message: error.message },
    });
  // Typed payment errors from any chain carry their own client-facing code.
  const typed = error as { name?: string; code?: unknown; status?: unknown; message?: unknown };
  if (
    typed &&
    typeof typed.code === "string" &&
    typeof typed.status === "number" &&
    typeof typed.message === "string" &&
    typeof typed.name === "string" &&
    typed.name.endsWith("PaymentError")
  )
    return res.status(typed.status).json({
      success: false,
      error: { code: typed.code, message: typed.message },
    });
  console.error(`[gift] ${scope} failed`, {
    message: error instanceof Error ? error.message : String(error),
  });
  const mapped = botPaymentError(error);
  return res.status(mapped.status).json({
    success: false,
    error: { code: mapped.code, message: mapped.message },
  });
}

/**
 * POST /api/gifts — create a gift for a non-NexusPay recipient.
 *
 * A gift has no destination yet, so its passkey approval binds the
 * unregistered identifier and gift terms instead of a resolved wallet. The
 * account password remains an alternative for accounts that have one; the
 * debited account is always re-derived server-side.
 */
export async function createGiftHandler(req: Request, res: Response) {
  try {
    const sender = await User.findById(req.user._id).select("+privateKey");
    if (!sender)
      return res.status(404).json({
        success: false,
        error: { code: "SENDER_NOT_FOUND", message: "Your account was not found." },
      });
    const {
      recipientIdentifier,
      amount,
      network,
      tokenSymbol,
      senderAddress,
      password,
      passkeyApproval,
    } = req.body;
    let confirmed = false;
    if (passkeyApproval) {
      let approval: Awaited<ReturnType<typeof verifyPaymentApproval>> = null;
      try {
        approval = await verifyPaymentApproval(
          req,
          "gift",
          typeof network === "string" ? network : undefined,
        );
      } catch {
        return res.status(503).json({
          success: false,
          error: {
            code: "PAYMENT_AUTH_UNAVAILABLE",
            message:
              "Passkey approval is temporarily unavailable. Try again in a moment.",
          },
        });
      }
      if (!approval)
        return res.status(401).json({
          success: false,
          error: {
            code: "PAYMENT_AUTH_INVALID",
            message:
              "Passkey approval expired or does not match this gift. Review and confirm again.",
          },
        });
      confirmed = true;
    } else if (
      typeof password === "string" &&
      !!sender.password &&
      (await bcrypt.compare(password, sender.password))
    ) {
      confirmed = true;
    }
    if (!confirmed)
      return res.status(401).json({
        success: false,
        error: {
          code: "PAYMENT_AUTH_REQUIRED",
          message: "Confirm this gift with your password or passkey.",
        },
      });
    const { gift, code } = await createGift(sender, {
      recipientIdentifier,
      amount,
      network,
      tokenSymbol,
      senderAddress,
    });
    const view = await toPublicView(gift);
    res.status(202).json({
      success: true,
      data: {
        ...view,
        code,
        claimUrl: "/claim",
      },
    });
  } catch (error) {
    fail(res, error, "create");
  }
}

/** GET /api/gifts/lookup?code=… — public status read for the claim page. */
export async function giftLookup(req: Request, res: Response) {
  try {
    const view = await lookupGift(req.query.code);
    res.set("Cache-Control", "no-store").json({ success: true, data: view });
  } catch (error) {
    fail(res, error, "lookup");
  }
}

/** POST /api/gifts/claim/external — code + destination wallet, no account. */
export async function claimExternal(req: Request, res: Response) {
  try {
    // The gift's chain validates the destination inside claimGift, so a TON,
    // Solana or Stellar address is accepted here too.
    const view = await claimGift(req.body.code, {
      address: String(req.body.address ?? ""),
    });
    res.json({ success: true, data: view });
  } catch (error) {
    fail(res, error, "claim-external");
  }
}

/** POST /api/gifts/claim/wallet — code holder signs in, funds land in their NexusPay account. */
export async function claimWallet(req: Request, res: Response) {
  try {
    const gift = await findGiftByCode(req.body.code);
    const adapter = await getGiftAdapter(gift.network);
    const address = await adapter.resolveClaimantAddress(req.user as any);
    const view = await claimGift(req.body.code, {
      address,
      userId: req.user._id,
    });
    res.json({ success: true, data: view });
  } catch (error) {
    fail(res, error, "claim-wallet");
  }
}

/** GET /api/gifts/networks — giftable chains/tokens for the create picker. */
export async function giftNetworks(_req: Request, res: Response) {
  try {
    const data = await giftableNetworks();
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) {
    fail(res, error, "networks");
  }
}

/** GET /api/gifts — the sender's own gift history. */
export async function listMyGifts(req: Request, res: Response) {
  try {
    const gifts = await Gift.find({ senderId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(50);
    const data = await Promise.all(
      gifts.map((gift) => toPublicView(gift as IGift)),
    );
    res.json({ success: true, data });
  } catch (error) {
    fail(res, error, "list");
  }
}
