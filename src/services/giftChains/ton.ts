import { getTonConfig, TON_DECIMALS, TON_GAS_RESERVE, type TonNetwork } from "../../config/ton";
import { TonTransfer } from "../../models/tonTransfer";
import type { GiftNetwork } from "../../models/gift";
import { formatAmount, parseAmount } from "../../utils/amounts";
import { GiftError } from "../giftBotEngine";
import { parseTonAddress } from "../tonAddress";
import { TonPaymentError } from "../tonErrors";
import { reconcileTonTransfer, submitTonTransfer } from "../tonTransfers";
import { deriveTonAccount, getTonBalanceUnits, resolveTonAccount } from "../tonWallet";
import type {
  GiftAdapter,
  GiftAsset,
  GiftAwaitOutcome,
  GiftLedgerRecord,
} from "./types";

type TonGiftNetwork = "ton" | "ton-testnet";

function serviceKey(network: TonGiftNetwork): TonNetwork {
  return network === "ton" ? "mainnet" : "testnet";
}

function unavailable(message: string, status = 503): GiftError {
  return new GiftError("GIFT_NETWORK_UNAVAILABLE", message, status);
}

/** Payment errors from the TON stack surface as typed gift failures. */
function asGiftError(error: unknown, fallback: string): GiftError {
  if (error instanceof TonPaymentError)
    return new GiftError(error.code, error.message, error.status);
  return new GiftError("GIFT_SUBMIT_FAILED", fallback, 502);
}

export function tonAdapter(network: TonGiftNetwork): GiftAdapter {
  const key = serviceKey(network);

  return {
    network,
    family: "ton",

    assertAvailable() {
      const config = getTonConfig(key);
      if (!config.enabled || !config.transfersEnabled)
        throw unavailable("Gifting is temporarily unavailable on this network.");
    },

    async resolveAsset(tokenSymbol?: string): Promise<GiftAsset> {
      const wanted = (tokenSymbol || "").trim().toUpperCase();
      if (wanted && wanted !== "TON")
        throw new GiftError(
          "GIFT_TOKEN_UNAVAILABLE",
          "TON is the only giftable asset on this network.",
          400,
        );
      const config = getTonConfig(key);
      const gasFloatUnits = parseAmount(
        process.env.GIFT_TON_GAS_FLOAT || formatAmount(TON_GAS_RESERVE * 5n, TON_DECIMALS),
        TON_DECIMALS,
      );
      if (gasFloatUnits <= 0n)
        throw new GiftError("GIFT_MISCONFIGURED", "Gift network reserve is invalid.", 503);
      return {
        tokenSymbol: "TON",
        tokenDecimals: TON_DECIMALS,
        nativeSymbol: "TON",
        nativeDecimals: TON_DECIMALS,
        gasFloatUnits: gasFloatUnits.toString(),
        minAmountUnits: 1_000_000n, // TON_MIN_SEND
        maxAmountUnits: config.maxSendUnits,
      };
    },

    async resolveSenderAddress(sender) {
      if (!sender.privateKey)
        throw new GiftError(
          "WALLET_KEY_UNAVAILABLE",
          "Your wallet signing key could not be read. No gift was created.",
          503,
        );
      const account = await resolveTonAccount(sender as any, key);
      return account.address;
    },

    async createEscrow(gift) {
      // Read-only: the transfer service persists the account row on first use.
      const derived = await deriveTonAccount(
        gift.escrow.privateKey,
        String(gift._id),
      );
      return derived.address;
    },

    async submitFunding(sender, gift, kind): Promise<GiftLedgerRecord> {
      if (!sender.privateKey)
        throw new GiftError("WALLET_KEY_UNAVAILABLE", "Your wallet signing key could not be read.", 503);
      const amount =
        kind === "funding_amount"
          ? gift.amount
          : formatAmount(BigInt(gift.gasFloatUnits), TON_DECIMALS);
      try {
        return await submitTonTransfer(
          sender as any,
          key,
          { recipientIdentifier: gift.escrow.address, amount },
          `gift-fund-${kind === "funding_amount" ? "amount" : "gas"}-${String(gift._id)}`,
        );
      } catch (error) {
        if (error instanceof TonPaymentError) throw error;
        throw asGiftError(error, "The TON funding transfer could not be submitted.");
      }
    },

    validateClaimAddress(address: string): string {
      try {
        // Canonical raw form: friendly input is accepted, raw is stored.
        return parseTonAddress(address, key).raw;
      } catch (error) {
        if (error instanceof TonPaymentError)
          throw new GiftError("INVALID_DESTINATION", "Destination wallet is invalid.");
        throw error;
      }
    },

    async resolveClaimantAddress(user) {
      if (!user.privateKey)
        throw new GiftError("WALLET_KEY_UNAVAILABLE", "Your wallet signing key could not be read.", 503);
      const account = await resolveTonAccount(user as any, key);
      return account.address;
    },

    async submitPayout(gift, destination): Promise<GiftLedgerRecord> {
      const owner = { _id: gift._id, privateKey: gift.escrow.privateKey };
      const prior = await TonTransfer.countDocuments({ userId: gift._id });
      try {
        return await submitTonTransfer(
          owner,
          key,
          { recipientIdentifier: destination, amount: gift.amount },
          `gift-payout-${String(gift._id)}-${prior + 1}`,
        );
      } catch (error) {
        if (error instanceof TonPaymentError) throw error;
        throw asGiftError(error, "The TON payout could not be submitted.");
      }
    },

    async submitRefund(gift, kind, amount): Promise<GiftLedgerRecord> {
      const owner = { _id: gift._id, privateKey: gift.escrow.privateKey };
      const prior = await TonTransfer.countDocuments({ userId: gift._id });
      try {
        return await submitTonTransfer(
          owner,
          key,
          {
            recipientIdentifier: gift.senderAddress,
            amount: kind === "refund_amount" ? gift.amount : amount,
          },
          `gift-${kind}-${String(gift._id)}-${prior + 1}`,
        );
      } catch (error) {
        if (error instanceof TonPaymentError) throw error;
        throw asGiftError(error, "The TON refund could not be submitted.");
      }
    },

    async quoteSweep(gift): Promise<string | null> {
      const balance = await getTonBalanceUnits(key, gift.escrow.address);
      const reserve = BigInt(gift.gasFloatUnits);
      if (balance <= reserve) return null;
      return formatAmount(balance - reserve, TON_DECIMALS);
    },

    async awaitTransfer(transferId, timeoutMs): Promise<GiftAwaitOutcome> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const record = await TonTransfer.findById(transferId);
        if (!record) return "missing";
        if (record.status === "confirmed") return "confirmed";
        if (record.status === "failed") return "failed";
        try {
          await reconcileTonTransfer(record);
        } catch {
          // RPC blip: the next pass reconciles again.
        }
        const fresh = await TonTransfer.findById(transferId);
        if (fresh?.status === "confirmed") return "confirmed";
        if (fresh?.status === "failed") return "failed";
        if (Date.now() >= deadline) return "pending";
        await new Promise((resolve) => setTimeout(resolve, 2_500));
      }
    },

    async txHashOf(transferId) {
      const record = await TonTransfer.findById(transferId).select("transactionHash");
      return record?.transactionHash || undefined;
    },

    isRetryableSubmitError(error: unknown): boolean {
      if (error instanceof TonPaymentError)
        return error.code === "PAYMENT_IN_PROGRESS";
      const message = error instanceof Error ? error.message : String(error);
      return /Another payment|Idempotency-Key already/i.test(message);
    },
  };
}
