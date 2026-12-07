import { Types } from "mongoose";
import { getAddress, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getBotConfig, type BotNetwork, type BotToken } from "../config/botchain";
import { BotTransfer } from "../models/botTransfer";
import { parseAmount, formatAmount } from "../utils/amounts";
import { botPaymentError, BotPaymentError } from "./botchainErrors";
import {
  prepareBotTransfer,
  resolveBotAccount,
  quoteMaxBotTransfer,
} from "./botchainWallet";
import {
  reconcileBotTransfer,
  submitBotTransfer,
  transferFingerprint,
} from "./botchainTransfers";
import type { IGift } from "../models/gift";

/**
 * Escrow transfers are system operations: the beneficiary's incoming record is
 * written by the deposit indexer, and history queries filter by real users, so
 * these outgoing records stay out of every customer feed.
 */
export const GIFT_SYSTEM_USER_ID = new Types.ObjectId(
  "696969696969696969696969",
);

const ACTIVE_STATUSES = ["preparing", "submitted", "pending", "review"];

export class GiftError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
    this.name = "GiftError";
  }
}

export function escrowKeyAddress(privateKey: string): string {
  return privateKeyToAccount(
    (privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`) as `0x${string}`,
  ).address;
}

/** Resolve (and persist) the per-gift smart account that holds the escrow. */
export async function resolveEscrowAccount(gift: IGift) {
  return resolveBotAccount(
    { _id: gift._id, privateKey: gift.escrow.privateKey },
    gift.network as BotNetwork,
    "gift",
  );
}

function giftNetwork(gift: IGift) {
  const config = getBotConfig(gift.network);
  if (!config.enabled || !config.transfersEnabled)
    throw new GiftError(
      "GIFT_NETWORK_UNAVAILABLE",
      "Gifting is temporarily unavailable on this network.",
      503,
    );
  return config;
}

/**
 * Sender → escrow leg. Runs through the regular botchain transfer path so the
 * sender's payment history, fee gate and reconciliation behave exactly like a
 * normal send.
 */
export async function submitGiftFundingTransfer(
  sender: { _id: unknown; privateKey?: string },
  gift: IGift,
  kind: "amount" | "gas",
) {
  giftNetwork(gift);
  if (!sender.privateKey)
    throw new GiftError(
      "WALLET_KEY_UNAVAILABLE",
      "Your wallet signing key could not be read. No gift was created.",
      503,
    );
  const tokenSymbol: BotToken = kind === "amount" ? "USDT" : "BOT";
  const amount =
    kind === "amount"
      ? gift.amount
      : formatAmount(BigInt(gift.gasFloatUnits), 18);
  const escrow = await resolveEscrowAccount(gift);
  return submitBotTransfer(
    sender as any,
    gift.network as BotNetwork,
    {
      recipientIdentifier: escrow.address,
      tokenSymbol,
      amount,
      senderAddress: gift.senderAddress,
    },
    `gift-fund-${kind}-${String(gift._id)}`,
  );
}

export type EscrowTransferKind = "payout" | "refund-usdt" | "refund-gas";

/**
 * Escrow → destination leg. One durable active debit per escrow address (the
 * existing (chainId, sender) lock), attempts numbered so a failed leg can be
 * retried without colliding with its own history.
 */
export async function submitEscrowTransfer(
  gift: IGift,
  input: {
    kind: EscrowTransferKind;
    recipient: string;
    token: BotToken;
    amount: string;
  },
) {
  const n = giftNetwork(gift);
  if (!isAddress(input.recipient))
    throw new GiftError("INVALID_DESTINATION", "Destination wallet is invalid.");
  const recipient = getAddress(input.recipient);
  const escrow = await resolveEscrowAccount(gift);
  const sender = escrow.address.toLowerCase();
  const active = await BotTransfer.findOne({
    chainId: n.id,
    sender,
    status: { $in: ACTIVE_STATUSES },
  }).sort({ createdAt: -1 });
  // A leg already in flight owns the escrow lock; the caller waits on it
  // instead of racing a second userOp through the same account.
  if (active) return active as any;
  const decimals = input.token === "BOT" ? 18 : 6;
  const units = parseAmount(input.amount, decimals);
  if (units <= 0n)
    throw new GiftError("INVALID_AMOUNT", "Gift amount must be positive.");
  const fingerprint = transferFingerprint({
    network: gift.network,
    recipient: recipient.toLowerCase(),
    symbol: input.token,
    amountUnits: units.toString(),
  });
  const prior = await BotTransfer.countDocuments({ sender });
  const record = await BotTransfer.create({
    userId: GIFT_SYSTEM_USER_ID,
    idempotencyKey: `gift-${input.kind}-${String(gift._id)}-${prior + 1}`,
    fingerprint,
    network: gift.network,
    chainId: n.id,
    sender,
    recipient,
    token: input.token,
    amount: formatAmount(units, decimals),
    amountUnits: units.toString(),
    direction: "outgoing",
    status: "preparing",
  });
  try {
    const prepared = await prepareBotTransfer(
      gift.network as BotNetwork,
      gift.escrow.privateKey,
      escrow.address,
      recipient,
      input.token,
      record.amount,
    );
    record.userOpHash = prepared.userOpHash;
    record.status = "submitted";
    await record.save();
    const hash = await prepared.submit();
    if (hash.toLowerCase() !== prepared.userOpHash.toLowerCase())
      throw new Error("Bundler returned an unexpected operation hash");
    record.status = "pending";
    await record.save();
  } catch (error) {
    const failure = botPaymentError(error);
    record.status = record.userOpHash ? "review" : "failed";
    record.failureCode = record.userOpHash
      ? "SUBMISSION_UNCERTAIN"
      : failure.code;
    record.failureReason = record.userOpHash
      ? "Submission outcome requires reconciliation; do not retry with a new payment key."
      : failure.message;
    try {
      await record.save();
    } catch {
      console.warn("[gift] escrow transfer state could not be persisted", {
        giftId: String(gift._id),
        kind: input.kind,
      });
    }
    if (!record.userOpHash) throw error;
  }
  return record as any;
}

export type TransferOutcome = "confirmed" | "failed" | "pending" | "missing";

/**
 * Poll one transfer to a terminal state, reconciling on every pass so a gift
 * never depends on the global worker being enabled.
 */
export async function awaitGiftTransfer(
  recordId: unknown,
  timeoutMs = 45_000,
): Promise<TransferOutcome> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = await BotTransfer.findById(recordId);
    if (!record) return "missing";
    if (record.status === "confirmed") return "confirmed";
    if (record.status === "failed") return "failed";
    if (record.userOpHash) {
      await reconcileBotTransfer(record);
      const fresh = await BotTransfer.findById(recordId);
      if (fresh?.status === "confirmed") return "confirmed";
      if (fresh?.status === "failed") return "failed";
    }
    if (Date.now() >= deadline)
      return (record.status as TransferOutcome) || "pending";
    await new Promise((resolve) => setTimeout(resolve, 2_500));
  }
}

/** Largest BOT sweep the escrow can send after reserving its own fee. */
export async function quoteEscrowSweep(gift: IGift) {
  const escrow = await resolveEscrowAccount(gift);
  try {
    const quote = await quoteMaxBotTransfer(
      gift.network as BotNetwork,
      gift.escrow.privateKey,
      escrow.address,
      escrow.address, // recipient placeholder; only the amount is used
    );
    return quote.amount;
  } catch (error) {
    if (error instanceof BotPaymentError && error.code === "INSUFFICIENT_GAS")
      return null;
    throw error;
  }
}
