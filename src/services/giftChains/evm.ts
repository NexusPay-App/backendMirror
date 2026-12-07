import { getContract, getRpcClient } from "thirdweb";
import { eth_getBalance } from "thirdweb/rpc";
import { balanceOf } from "thirdweb/extensions/erc20";
import { getAddress, isAddress } from "viem";
import { client } from "../auth";
import { chains } from "../../config/chains";
import { getTokenConfig } from "../../config/tokens";
import {
  paymentChain,
  isUserFundedNetwork,
} from "../../config/mainnetPayments";
import { GiftTransfer } from "../../models/giftTransfer";
import type { GiftTokenSymbol } from "../../models/gift";
import { formatAmount, parseAmount } from "../../utils/amounts";
import { GiftError } from "../giftBotEngine";
import { sendToken } from "../token";
import { deriveSmartWalletAddress } from "../walletProvisioning";
import type {
  GiftAdapter,
  GiftAsset,
  GiftAwaitOutcome,
  GiftLedgerRecord,
} from "./types";

type EvmGiftNetwork = "base" | "arbitrum" | "ethereum" | "arc";

const GIFTABLE: Record<EvmGiftNetwork, GiftTokenSymbol[]> = {
  base: ["USDT", "USDC", "ETH"],
  arbitrum: ["USDT", "USDC", "ETH"],
  ethereum: ["USDT", "USDC", "ETH"],
  arc: ["USDC"],
};

function unavailable(message: string, status = 503): GiftError {
  return new GiftError("GIFT_NETWORK_UNAVAILABLE", message, status);
}

function nativeSymbolFor(network: EvmGiftNetwork): "ETH" | "USDC" {
  return network === "arc" ? "USDC" : "ETH";
}

function nativeDecimalsFor(network: EvmGiftNetwork): number {
  // Arc's fee asset is USDC behind the 6-decimal facade; every other EVM
  // gift network pays gas in 18-decimal ETH.
  return network === "arc" ? 6 : 18;
}

async function senderAddressFor(
  network: EvmGiftNetwork,
  sender: { privateKey?: string | null; walletAddress?: string | null },
): Promise<string> {
  if (sender.walletAddress) return sender.walletAddress;
  if (!sender.privateKey)
    throw new GiftError(
      "WALLET_KEY_UNAVAILABLE",
      "Your wallet signing key could not be read. No gift was created.",
      503,
    );
  const derived = await deriveSmartWalletAddress(sender.privateKey, network);
  return derived.address;
}

/**
 * Create-or-reuse the ledger row. `fresh` is true only when this call created
 * it: an existing row is NEVER re-sent (a crash mid-send or a concurrent
 * driver must converge through awaitTransfer instead of risking a double
 * payment), which is what the unique idempotency key guarantees.
 */
async function ledgerRow(fields: {
  giftId: unknown;
  senderId: unknown;
  network: EvmGiftNetwork;
  kind: "funding_amount" | "funding_gas" | "payout" | "refund_amount" | "refund_gas";
  tokenSymbol: string;
  amount: string;
  recipient: string;
  idempotencyKey: string;
}): Promise<{ row: any; fresh: boolean }> {
  try {
    const row = await GiftTransfer.create({ ...fields, status: "preparing" });
    return { row, fresh: true };
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const existing = await GiftTransfer.findOne({
      idempotencyKey: fields.idempotencyKey,
    });
    if (!existing) throw error;
    return { row: existing, fresh: false };
  }
}

/** Run `sendToken` and fold the outcome into the ledger row. */
async function runSend(
  row: any,
  params: {
    recipient: string;
    amount: string;
    network: EvmGiftNetwork;
    privateKey: string;
    tokenSymbol: string;
    expectedSender?: string;
  },
) {
  try {
    const { transactionHash } = await sendToken(
      params.recipient,
      params.amount,
      params.network,
      params.privateKey,
      params.tokenSymbol as any,
      params.expectedSender,
    );
    row.transactionHash = transactionHash;
    row.status = "confirmed";
    await row.save();
  } catch (error) {
    // sendToken awaits the receipt, so a throw means no usable hash came
    // back; the row fails closed and the gift flow decides what to do.
    row.status = "failed";
    row.failureCode =
      (error as any)?.code && typeof (error as any).code === "string"
        ? (error as any).code
        : "EVM_SEND_FAILED";
    row.failureReason =
      error instanceof Error ? error.message : String(error);
    try {
      await row.save();
    } catch {
      console.warn("[gift] EVM ledger state could not be persisted", {
        giftId: String(row.giftId),
        kind: row.kind,
      });
    }
    throw error;
  }
  return row;
}

export function evmAdapter(network: EvmGiftNetwork): GiftAdapter {
  const chainId = chains[network].id;

  return {
    network,
    family: "evm",

    assertAvailable() {
      if (!isUserFundedNetwork(network))
        throw unavailable("Gifting is temporarily unavailable on this network.");
    },

    async resolveAsset(tokenSymbol?: string): Promise<GiftAsset> {
      const giftable = GIFTABLE[network];
      const wanted = (tokenSymbol || "").trim().toUpperCase();
      const symbol = wanted || (giftable.includes("USDT") ? "USDT" : giftable[0]);
      if (!(giftable as string[]).includes(symbol))
        throw new GiftError(
          "GIFT_TOKEN_UNAVAILABLE",
          `${symbol || "That asset"} is not giftable on this network.`,
          400,
        );
      const token = getTokenConfig(network, symbol as any);
      if (!token)
        throw new GiftError("GIFT_TOKEN_UNAVAILABLE", "That asset is not giftable on this network.", 400);
      const nativeSymbol = nativeSymbolFor(network);
      const nativeDecimals = nativeDecimalsFor(network);
      const floatEnv = process.env.GIFT_EVM_GAS_FLOAT;
      const gasFloatUnits = parseAmount(
        floatEnv || (network === "arc" ? "0.05" : "0.001"),
        nativeDecimals,
      );
      if (gasFloatUnits <= 0n)
        throw new GiftError("GIFT_MISCONFIGURED", "Gift network reserve is invalid.", 503);
      return {
        tokenSymbol: symbol as GiftTokenSymbol,
        tokenDecimals: token.decimals,
        nativeSymbol,
        nativeDecimals,
        gasFloatUnits: gasFloatUnits.toString(),
        minAmountUnits: 0n,
        // sendToken enforces no per-payment cap of its own.
        maxAmountUnits: 2n ** 255n,
      };
    },

    async resolveSenderAddress(sender) {
      return senderAddressFor(network, sender);
    },

    async createEscrow(gift) {
      const derived = await deriveSmartWalletAddress(
        gift.escrow.privateKey,
        network,
      );
      return derived.address;
    },

    async submitFunding(sender, gift, kind): Promise<GiftLedgerRecord> {
      if (!sender.privateKey)
        throw new GiftError(
          "WALLET_KEY_UNAVAILABLE",
          "Your wallet signing key could not be read.",
          503,
        );
      const tokenSymbol =
        kind === "funding_amount" ? gift.tokenSymbol : nativeSymbolFor(network);
      const amount =
        kind === "funding_amount"
          ? gift.amount
          : formatAmount(BigInt(gift.gasFloatUnits), nativeDecimalsFor(network));
      const { row, fresh } = await ledgerRow({
        giftId: gift._id,
        senderId: sender._id,
        network,
        kind,
        tokenSymbol,
        amount,
        recipient: gift.escrow.address,
        idempotencyKey: `gift-fund-${kind === "funding_amount" ? "amount" : "gas"}-${String(gift._id)}`,
      });
      if (!fresh) return row;
      return runSend(row, {
        recipient: gift.escrow.address,
        amount,
        network,
        privateKey: sender.privateKey,
        tokenSymbol,
        expectedSender: sender.walletAddress || undefined,
      });
    },

    validateClaimAddress(address: string): string {
      if (!isAddress(address))
        throw new GiftError("INVALID_DESTINATION", "Destination wallet is invalid.");
      return getAddress(address);
    },

    async resolveClaimantAddress(user) {
      return senderAddressFor(network, user);
    },

    async submitPayout(gift, destination): Promise<GiftLedgerRecord> {
      const prior = await GiftTransfer.countDocuments({ giftId: gift._id });
      const { row, fresh } = await ledgerRow({
        giftId: gift._id,
        senderId: gift._id,
        network,
        kind: "payout",
        tokenSymbol: gift.tokenSymbol,
        amount: gift.amount,
        recipient: destination,
        idempotencyKey: `gift-payout-${String(gift._id)}-${prior + 1}`,
      });
      if (!fresh) return row;
      return runSend(row, {
        recipient: destination,
        amount: gift.amount,
        network,
        privateKey: gift.escrow.privateKey,
        tokenSymbol: gift.tokenSymbol,
        expectedSender: gift.escrow.address,
      });
    },

    async submitRefund(gift, kind, amount): Promise<GiftLedgerRecord> {
      const tokenSymbol =
        kind === "refund_amount" ? gift.tokenSymbol : nativeSymbolFor(network);
      const legAmount = kind === "refund_amount" ? gift.amount : amount;
      const prior = await GiftTransfer.countDocuments({ giftId: gift._id });
      const { row, fresh } = await ledgerRow({
        giftId: gift._id,
        senderId: gift._id,
        network,
        kind,
        tokenSymbol,
        amount: legAmount,
        recipient: gift.senderAddress,
        idempotencyKey: `gift-${kind}-${String(gift._id)}-${prior + 1}`,
      });
      if (!fresh) return row;
      return runSend(row, {
        recipient: gift.senderAddress,
        amount: legAmount,
        network,
        privateKey: gift.escrow.privateKey,
        tokenSymbol,
        expectedSender: gift.escrow.address,
      });
    },

    async quoteSweep(gift): Promise<string | null> {
      const chain = paymentChain(network, chainId);
      if (network === "arc") {
        const token = getTokenConfig("arc", "USDC");
        if (!token) return null;
        const contract = getContract({
          client,
          chain,
          address: token.address as `0x${string}`,
        });
        const balance = await balanceOf({
          contract,
          address: gift.escrow.address as `0x${string}`,
        });
        const reserve = BigInt(gift.gasFloatUnits);
        if (balance <= reserve) return null;
        return formatAmount(balance - reserve, token.decimals);
      }
      const balance = await eth_getBalance(getRpcClient({ client, chain }), {
        address: gift.escrow.address as `0x${string}`,
      });
      const reserve = BigInt(gift.gasFloatUnits);
      if (balance <= reserve) return null;
      return formatAmount(balance - reserve, 18);
    },

    async awaitTransfer(transferId, timeoutMs): Promise<GiftAwaitOutcome> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const row = await GiftTransfer.findById(transferId);
        if (!row) return "missing";
        if (row.status === "confirmed") return "confirmed";
        if (row.status === "failed") return "failed";
        const age = Date.now() - (row as any).createdAt?.getTime?.();
        if (row.status === "review" || (Number.isFinite(age) && age > 90_000)) {
          // sendToken is synchronous: a row stuck before confirmation means the
          // process died mid-send and the outcome cannot be inferred here.
          if (row.status !== "review") {
            row.status = "review";
            row.failureCode = "SUBMISSION_UNCERTAIN";
            row.failureReason =
              "Submission outcome requires reconciliation; do not retry with a new payment key.";
            try {
              await row.save();
            } catch {
              /* keep polling */
            }
          }
          return "failed";
        }
        if (Date.now() >= deadline) return "pending";
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    },

    async txHashOf(transferId) {
      const row = await GiftTransfer.findById(transferId).select(
        "transactionHash",
      );
      return row?.transactionHash || undefined;
    },

    // sendToken errors are not safely classifiable as pre- or post-broadcast,
    // so a failed attempt never retries with a fresh key (double-send risk).
    isRetryableSubmitError(): boolean {
      return false;
    },
  };
}
