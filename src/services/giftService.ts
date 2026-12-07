import { createHmac, randomInt, randomBytes } from "node:crypto";
import {
  Gift,
  type IGift,
  type GiftStatus,
} from "../models/gift";
import { User } from "../models/models";
import { formatAmount, parseAmount } from "../utils/amounts";
import { normalizeBotRecipientPhone } from "./botchainTransfers";
import { GiftError, escrowKeyAddress } from "./giftBotEngine";
import { getGiftAdapter } from "./giftChains/registry";
import type { GiftAdapter, GiftAsset } from "./giftChains/types";

/** Confusing lookalikes removed: I, L, O, 0, 1 are never issued. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const CLAIM_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Issue a 12-character code (~59 bits) grouped for verbal sharing. */
export function generateGiftCode(): string {
  let bare = "";
  for (let i = 0; i < 12; i += 1)
    bare += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${bare.slice(0, 4)}-${bare.slice(4, 8)}-${bare.slice(8, 12)}`;
}

/** Canonicalize user input before hashing so lookalike formats match. */
export function normalizeGiftCode(raw: unknown): string {
  const clean = String(raw ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (clean.length !== 12) return "";
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}`;
}

function hashGiftCode(code: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not configured");
  return createHmac("sha256", secret).update(`nexuspay-gift:${code}`).digest("hex");
}

function maskRecipient(identifier: string): string {
  const trimmed = identifier.trim();
  if (trimmed.includes("@")) {
    const at = trimmed.indexOf("@");
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at + 1);
    return `${local.slice(0, 1)}***@${domain}`;
  }
  const phone = normalizeBotRecipientPhone(trimmed);
  if (phone.length <= 7) return `${phone.slice(0, 2)}***`;
  return `${phone.slice(0, 5)}***${phone.slice(-2)}`;
}

async function findRecipientUser(identifier: string) {
  const trimmed = identifier.trim();
  if (trimmed.includes("@"))
    return User.findOne({ email: trimmed.toLowerCase() }).select("_id");
  const phone = normalizeBotRecipientPhone(trimmed);
  const candidates = [phone];
  if (!phone.startsWith("+")) candidates.push(`+${phone}`);
  return User.findOne({ phoneNumber: { $in: candidates } }).select("_id");
}

function validateIdentifier(identifier: string): string {
  const trimmed = String(identifier ?? "").trim();
  if (trimmed.includes("@")) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) || trimmed.length > 254)
      throw new GiftError(
        "INVALID_RECIPIENT",
        "Enter the recipient's email address.",
      );
    return trimmed.toLowerCase();
  }
  const phone = normalizeBotRecipientPhone(trimmed);
  if (!/^\+\d{8,15}$/.test(phone))
    throw new GiftError(
      "INVALID_RECIPIENT",
      "Enter the recipient's phone number in international format, for example +254712345678.",
    );
  return phone;
}

function validateAmount(amount: unknown, asset: GiftAsset): { decimal: string; units: bigint } {
  const decimal = String(amount ?? "").trim();
  if (!/^(0|[1-9]\d*)(\.\d+)?$/.test(decimal) || decimal.length > 40)
    throw new GiftError("INVALID_AMOUNT", "Enter a positive gift amount.");
  let units: bigint;
  try {
    units = parseAmount(decimal, asset.tokenDecimals);
  } catch {
    throw new GiftError(
      "INVALID_AMOUNT",
      `Enter a positive gift amount within ${asset.tokenSymbol}'s decimal precision.`,
    );
  }
  if (units <= 0n)
    throw new GiftError("INVALID_AMOUNT", "Enter a positive gift amount.");
  if (units < asset.minAmountUnits)
    throw new GiftError(
      "INVALID_AMOUNT",
      `The minimum gift amount is ${formatAmount(asset.minAmountUnits, asset.tokenDecimals)} ${asset.tokenSymbol}.`,
    );
  if (units > asset.maxAmountUnits)
    throw new GiftError(
      "INVALID_AMOUNT",
      `The maximum gift amount is ${formatAmount(asset.maxAmountUnits, asset.tokenDecimals)} ${asset.tokenSymbol}.`,
    );
  return { decimal, units };
}

export interface CreateGiftInput {
  recipientIdentifier: string;
  amount: string;
  network: string;
  tokenSymbol?: string;
  senderAddress?: string;
}

/** Resolve the chain adapter; unknown networks fail 400, disabled ones 503. */
async function adapterOrThrow(network: string): Promise<GiftAdapter> {
  const adapter = await getGiftAdapter(network);
  adapter.assertAvailable();
  return adapter;
}

/**
 * Create a gift for someone without a NexusPay account. The code is returned
 * exactly once; only its HMAC is stored.
 */
export async function createGift(
  sender: { _id: unknown; privateKey?: string; walletAddress?: string },
  input: CreateGiftInput,
) {
  const adapter = await adapterOrThrow(input.network);
  const asset = await adapter.resolveAsset(input.tokenSymbol);
  if (!sender.privateKey)
    throw new GiftError(
      "WALLET_KEY_UNAVAILABLE",
      "Your wallet signing key could not be read. No gift was created.",
      503,
    );
  const recipientIdentifier = validateIdentifier(input.recipientIdentifier);
  const { decimal, units } = validateAmount(input.amount, asset);
  const senderAccount = await adapter.resolveSenderAddress(sender);
  if (
    input.senderAddress &&
    input.senderAddress.toLowerCase() !== senderAccount.toLowerCase()
  )
    throw new GiftError(
      "SENDER_MISMATCH",
      "Sender must match your authenticated wallet",
      403,
    );
  const inNetwork = await findRecipientUser(recipientIdentifier);
  if (inNetwork)
    throw new GiftError(
      "RECIPIENT_IN_NETWORK",
      "This person already has a NexusPay account — send to their phone, email or wallet directly instead of a gift code.",
      409,
    );
  const gasFloatUnits = BigInt(asset.gasFloatUnits);
  if (gasFloatUnits <= 0n)
    throw new GiftError("GIFT_MISCONFIGURED", "Gift network reserve is invalid.", 503);

  const code = generateGiftCode();
  const escrowKey = `0x${randomBytes(32).toString("hex")}`;
  let gift: IGift;
  try {
    gift = await Gift.create({
      codeHash: hashGiftCode(code),
      senderId: sender._id,
      senderAddress: senderAccount.toLowerCase(),
      recipientIdentifier,
      recipientHint: maskRecipient(recipientIdentifier),
      network: input.network,
      tokenSymbol: asset.tokenSymbol,
      amount: decimal,
      amountUnits: units.toString(),
      gasFloatUnits: gasFloatUnits.toString(),
      escrow: { address: escrowKeyAddress(escrowKey), privateKey: escrowKey },
      status: "funding_amount",
    });
  } catch (error: any) {
    if (error?.code === 11000)
      throw new GiftError("GIFT_UNAVAILABLE", "Could not issue a gift code. Try again.", 503);
    throw error;
  }
  // Persist/derive the escrow account (chains derive it from the gift id +
  // escrow key), then start the funding pipeline without holding the request
  // open. Botchain keeps the raw key address on the gift; the account-derived
  // chains replace the placeholder with their real address.
  const escrowAddress = await adapter.createEscrow(gift);
  if (escrowAddress && escrowAddress !== gift.escrow.address) {
    gift.escrow.address = escrowAddress;
    await gift.save();
  }
  void giftPipeline
    .drive(String(gift._id))
    .catch((error) => {
      console.error("[gift] funding pipeline crashed", {
        giftId: String(gift._id),
        message: error instanceof Error ? error.message : String(error),
      });
    });
  return { gift, code };
}

/**
 * Indirection so tests can disable the fire-and-forget funding pipeline.
 * Production behaviour is unchanged: creation never waits on chain legs.
 */
export const giftPipeline = {
  drive: (giftId: string, maxPasses?: number) =>
    driveGiftFunding(giftId, maxPasses),
};

async function loadSender(gift: IGift) {
  const sender = await User.findById(gift.senderId).select("+privateKey");
  if (!sender) throw new GiftError("SENDER_NOT_FOUND", "The gift sender no longer exists.", 410);
  return sender;
}

async function markFailed(gift: IGift, reason: string) {
  gift.failureReason = reason.slice(0, 500);
  // Amount never landed: nothing to sweep. Gas leg failed after the USDT
  // landed: refund the escrow so the sender is made whole automatically.
  if (gift.status === "funding_amount") {
    gift.status = "failed";
    await gift.save();
    return;
  }
  gift.status = "refunding";
  await gift.save();
  await driveRefund(gift).catch((error) => {
    console.error("[gift] refund after funding failure could not start", {
      giftId: String(gift._id),
      message: error instanceof Error ? error.message : String(error),
    });
  });
}

/** Advance funding states; safe to run concurrently with the worker. */
export async function driveGiftFunding(giftId: string, maxPasses = 60) {
  let adapter: GiftAdapter | undefined;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const gift = await Gift.findById(giftId);
    if (!gift || !["funding_amount", "funding_gas"].includes(gift.status))
      return;
    try {
      adapter = await adapterOrThrow(gift.network);
      if (gift.status === "funding_amount") {
        if (!gift.fundTransferId) {
          const sender = await loadSender(gift);
          const record = await adapter.submitFunding(sender, gift, "funding_amount");
          gift.fundTransferId = String(record._id);
          await gift.save();
        } else {
          const outcome = await adapter.awaitTransfer(gift.fundTransferId, 20_000);
          if (outcome === "confirmed") {
            gift.status = "funding_gas";
            await gift.save();
            continue;
          }
          if (outcome === "failed") {
            await markFailed(gift, "The gift funding transfer failed before any funds were secured.");
            return;
          }
        }
      } else if (gift.status === "funding_gas") {
        if (!gift.gasTransferId) {
          const sender = await loadSender(gift);
          const record = await adapter.submitFunding(sender, gift, "funding_gas");
          gift.gasTransferId = String(record._id);
          await gift.save();
        } else {
          const outcome = await adapter.awaitTransfer(gift.gasTransferId, 20_000);
          if (outcome === "confirmed") {
            gift.status = "pending";
            gift.expiresAt = new Date(Date.now() + CLAIM_WINDOW_MS);
            await gift.save();
            return;
          }
          if (outcome === "failed") {
            await markFailed(
              gift,
              "The network reserve transfer failed; the gift amount is being returned to the sender.",
            );
            return;
          }
        }
      }
    } catch (error: any) {
      const message = error instanceof Error ? error.message : String(error);
      if (!adapter?.isRetryableSubmitError(error)) {
        await markFailed(gift, message);
        return;
      }
      // Another debit from the sender account is still settling; retry below.
    }
    await new Promise((resolve) => setTimeout(resolve, 4_000));
  }
}

export interface GiftPublicView {
  id: string;
  status: GiftStatus;
  amount: string;
  tokenSymbol: string;
  network: string;
  recipientHint: string;
  expiresAt: string | null;
  createdAt: string;
  claimDestination?: string;
  claimTxHash?: string;
  refundTxHash?: string;
  failureReason?: string;
}

async function txHashOf(network: string, recordId?: string): Promise<string | undefined> {
  if (!recordId) return undefined;
  try {
    const adapter = await getGiftAdapter(network);
    return await adapter.txHashOf(recordId);
  } catch {
    return undefined;
  }
}

export async function toPublicView(gift: IGift): Promise<GiftPublicView> {
  return {
    id: String(gift._id),
    status: gift.status,
    amount: gift.amount,
    tokenSymbol: gift.tokenSymbol,
    network: gift.network,
    recipientHint: gift.recipientHint,
    expiresAt: gift.expiresAt ? gift.expiresAt.toISOString() : null,
    createdAt: (gift as any).createdAt?.toISOString?.() ?? "",
    claimDestination: gift.claimDestination,
    claimTxHash: await txHashOf(gift.network, gift.payoutTransferId),
    refundTxHash:
      (await txHashOf(gift.network, gift.refundUsdtTransferId)) ||
      (await txHashOf(gift.network, gift.refundGasTransferId)),
    failureReason: gift.failureReason,
  };
}

function statusError(gift: IGift): GiftError {
  switch (gift.status) {
    case "pending":
      // Lost a race with a concurrent transition; the caller retries.
      return new GiftError("GIFT_NOT_READY", "This gift is not claimable yet.", 409);
    case "funding_amount":
    case "funding_gas":
      return new GiftError(
        "GIFT_NOT_READY",
        "This gift is still being funded. Ask the sender to wait a moment, then try again.",
        409,
      );
    case "claiming":
      return new GiftError(
        "GIFT_CLAIM_IN_PROGRESS",
        "This gift is already being claimed. Check the status in a moment.",
        409,
      );
    case "claimed":
      return new GiftError("GIFT_ALREADY_CLAIMED", "This gift has already been claimed.", 410);
    case "refunding":
    case "refunded":
      return new GiftError(
        "GIFT_EXPIRED",
        "This gift expired and was returned to the sender.",
        410,
      );
    case "failed":
    default:
      return new GiftError(
        "GIFT_FAILED",
        gift.failureReason
          ? `This gift could not be completed: ${gift.failureReason}`
          : "This gift could not be completed and was closed.",
        410,
      );
  }
}

async function findByCode(rawCode: unknown): Promise<IGift> {
  const code = normalizeGiftCode(rawCode);
  if (!code)
    throw new GiftError("GIFT_NOT_FOUND", "That gift code is not valid.", 404);
  const gift = await Gift.findOne({ codeHash: hashGiftCode(code) });
  if (!gift)
    throw new GiftError("GIFT_NOT_FOUND", "That gift code is not valid.", 404);
  return gift;
}

export const findGiftByCode = findByCode;

/** Read a gift by code. Also drives in-flight claims/refunds to a decision. */
export async function lookupGift(rawCode: unknown) {
  const gift = await findByCode(rawCode);
  await settleGiftTransitions(gift);
  const fresh = (await Gift.findById(gift._id)) as IGift;
  return toPublicView(fresh);
}

/** Resolve claiming/refunding records so status never strands without a worker. */
export async function settleGiftTransitions(gift: IGift): Promise<void> {
  if (gift.status === "claiming" && gift.payoutTransferId) {
    let outcome: "confirmed" | "failed" | "pending" | "missing";
    try {
      const adapter = await adapterOrThrow(gift.network);
      outcome = await adapter.awaitTransfer(gift.payoutTransferId, 10_000);
    } catch {
      // Network unavailable right now: leave `claiming` for a later pass.
      return;
    }
    if (outcome === "confirmed") {
      await Gift.updateOne(
        { _id: gift._id, status: "claiming" },
        { $set: { status: "claimed" } },
      );
    } else if (outcome === "failed") {
      await Gift.updateOne(
        { _id: gift._id, status: "claiming" },
        {
          $set: {
            status: "pending",
            claimDestination: undefined,
            claimOpHash: undefined,
            failureReason: "The payout failed before confirmation; the gift can be claimed again.",
          },
        },
      );
    }
    return;
  }
  if (gift.status === "refunding") await driveRefund(gift);
}

export interface ClaimDestination {
  address: string;
  userId?: unknown;
}

/**
 * Claim atomically: only one transition out of `pending` can win, so a code
 * can never be double-spent even under concurrent attempts.
 */
export async function claimGift(
  rawCode: unknown,
  destination: ClaimDestination,
) {
  const code = normalizeGiftCode(rawCode);
  if (!code)
    throw new GiftError("GIFT_NOT_FOUND", "That gift code is not valid.", 404);
  const codeHash = hashGiftCode(code);
  const existing = await Gift.findOne({ codeHash });
  if (!existing)
    throw new GiftError("GIFT_NOT_FOUND", "That gift code is not valid.", 404);
  // Chain-specific validation (EVM checksum, TON/Solana/Stellar shapes) runs
  // before the claim lock so a bad destination never consumes `pending`.
  const adapter = await adapterOrThrow((existing as IGift).network);
  const address = await adapter.validateClaimAddress(destination.address);
  const gift = await Gift.findOneAndUpdate(
    { codeHash, status: "pending" },
    {
      $set: {
        status: "claiming",
        claimDestination: address,
        ...(destination.userId ? { claimantUserId: destination.userId } : {}),
      },
    },
    { new: true },
  );
  if (!gift) throw statusError(existing as IGift);
  try {
    const record = await adapter.submitPayout(gift as IGift, address);
    gift.payoutTransferId = String(record._id);
    if (record.userOpHash) gift.claimOpHash = record.userOpHash;
    await gift.save();
    const outcome = await adapter.awaitTransfer(record._id, 45_000);
    if (outcome === "confirmed") {
      gift.status = "claimed";
      await gift.save();
      return toPublicView(gift as IGift);
    }
    if (outcome === "failed") {
      await Gift.updateOne(
        { _id: gift._id, status: "claiming" },
        {
          $set: {
            status: "pending",
            claimDestination: undefined,
            claimOpHash: undefined,
            failureReason: undefined,
          },
        },
      );
      throw new GiftError(
        "GIFT_PAYOUT_FAILED",
        "The payout could not be completed. The gift is still available — try again.",
        502,
      );
    }
    // Submission landed but confirmation outlasted the request: status stays
    // `claiming`; lookup/worker drive it to claimed or back to pending.
    return toPublicView((await Gift.findById(gift._id)) as IGift);
  } catch (error) {
    if (error instanceof GiftError) throw error;
    await Gift.updateOne(
      { _id: gift._id, status: "claiming" },
      {
        $set: {
          status: "pending",
          claimDestination: undefined,
          claimOpHash: undefined,
        },
      },
    );
    throw error;
  }
}

/** Return the escrow (amount + leftover reserve) to the sender. */
const refundLocks = new Map<string, Promise<void>>();

export async function driveRefund(gift: IGift): Promise<void> {
  const key = String(gift._id);
  const inFlight = refundLocks.get(key);
  if (inFlight) return inFlight;
  const run = (async () => {
    const fresh = (await Gift.findById(gift._id)) as IGift | null;
    if (!fresh || fresh.status !== "refunding") return;
    const adapter = await adapterOrThrow(fresh.network);
    if (!fresh.refundUsdtTransferId) {
      const record = await adapter.submitRefund(
        fresh,
        "refund_amount",
        fresh.amount,
      );
      fresh.refundUsdtTransferId = String(record._id);
      await fresh.save();
    }
    const amountLeg = await adapter.awaitTransfer(fresh.refundUsdtTransferId, 30_000);
    if (amountLeg === "failed" || amountLeg === "missing") {
      // Keep `refunding`: drop the dead pointer so the next cycle re-enters
      // the submit path and retries with a fresh attempt number instead of
      // re-awaiting a terminal record forever.
      fresh.refundUsdtTransferId = undefined;
      await fresh.save();
      return;
    }
    if (amountLeg !== "confirmed") return;
    if (!fresh.refundGasTransferId) {
      const sweep = await adapter.quoteSweep(fresh);
      if (sweep) {
        const record = await adapter.submitRefund(fresh, "refund_gas", sweep);
        fresh.refundGasTransferId = String(record._id);
        await fresh.save();
      } else {
        fresh.status = "refunded";
        await fresh.save();
        return;
      }
    }
    const gasLeg = await adapter.awaitTransfer(fresh.refundGasTransferId, 30_000);
    if (gasLeg === "confirmed" || gasLeg === "failed" || gasLeg === "missing") {
      fresh.status = "refunded";
      await fresh.save();
    }
  })().finally(() => refundLocks.delete(key));
  refundLocks.set(key, run);
  return run;
}

/**
 * One worker cycle: refund expired gifts, resume interrupted funding, settle
 * in-flight claims. Idempotent — every transition is an atomic status guard.
 */
export async function runGiftWorkerCycle(): Promise<void> {
  const expired = await Gift.find({
    status: "pending",
    expiresAt: { $lte: new Date() },
  }).limit(20);
  for (const gift of expired) {
    const claimed = await Gift.findOneAndUpdate(
      { _id: gift._id, status: "pending", expiresAt: { $lte: new Date() } },
      { $set: { status: "refunding" } },
      { new: true },
    );
    if (claimed) await driveRefund(claimed as IGift);
  }
  const refunding = await Gift.find({ status: "refunding" }).limit(10);
  for (const gift of refunding) await driveRefund(gift);

  const stuck = await Gift.find({
    status: { $in: ["funding_amount", "funding_gas", "claiming"] },
    updatedAt: { $lt: new Date(Date.now() - 30_000) },
  }).limit(10);
  for (const gift of stuck) {
    if (gift.status === "claiming") await settleGiftTransitions(gift);
    else await driveGiftFunding(String(gift._id), 1).catch(() => undefined);
  }
}

/** Internal helper used by tests: force an expiry sweep for one gift. */
export async function expireGiftNow(giftId: unknown) {
  return Gift.updateOne(
    { _id: giftId, status: "pending" },
    { $set: { expiresAt: new Date(Date.now() - 1_000) } },
  );
}

export { GiftError };
