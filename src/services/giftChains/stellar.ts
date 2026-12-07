import { StrKey } from "@stellar/stellar-sdk";
import {
  getStellarConfig,
  STELLAR_DECIMALS,
  type StellarNetwork,
} from "../../config/stellar";
import { ChainTransfer } from "../../models/chainTransfer";
import type { GiftNetwork } from "../../models/gift";
import { formatAmount, parseAmount } from "../../utils/amounts";
import { ChainPaymentError } from "../chainErrors";
import { GiftError } from "../giftBotEngine";
import {
  reconcileStellarTransfer,
  submitStellarTransfer,
} from "../stellarTransfers";
import {
  deriveStellarAccount,
  getStellarBalanceUnits,
  resolveStellarAccount,
} from "../stellarWallet";
import type {
  GiftAdapter,
  GiftAsset,
  GiftAwaitOutcome,
  GiftLedgerRecord,
} from "./types";

type StellarGiftNetwork = "stellar" | "stellar-testnet";

function serviceKey(network: StellarGiftNetwork): StellarNetwork {
  return network === "stellar" ? "mainnet" : "testnet";
}

function unavailable(message: string, status = 503): GiftError {
  return new GiftError("GIFT_NETWORK_UNAVAILABLE", message, status);
}

export function stellarAdapter(network: StellarGiftNetwork): GiftAdapter {
  const key = serviceKey(network);

  return {
    network,
    family: "stellar",

    assertAvailable() {
      const config = getStellarConfig(key);
      if (!config.enabled || !config.transfersEnabled)
        throw unavailable("Gifting is temporarily unavailable on this network.");
    },

    async resolveAsset(tokenSymbol?: string): Promise<GiftAsset> {
      // XLM only: an issued-asset gift would need a server-signed trustline on
      // the fresh escrow, which the transfer service does not do yet.
      const wanted = (tokenSymbol || "").trim().toUpperCase();
      if (wanted && wanted !== "XLM")
        throw new GiftError(
          "GIFT_TOKEN_UNAVAILABLE",
          "XLM is the only giftable asset on this network.",
          400,
        );
      const config = getStellarConfig(key);
      const gasFloatUnits = parseAmount(
        process.env.GIFT_STELLAR_GAS_FLOAT || "1.1",
        STELLAR_DECIMALS,
      );
      if (gasFloatUnits <= 0n)
        throw new GiftError("GIFT_MISCONFIGURED", "Gift network reserve is invalid.", 503);
      return {
        tokenSymbol: "XLM",
        tokenDecimals: STELLAR_DECIMALS,
        nativeSymbol: "XLM",
        nativeDecimals: STELLAR_DECIMALS,
        gasFloatUnits: gasFloatUnits.toString(),
        // The escrow is created on its first funding leg, and account
        // creation needs the 1 XLM base reserve.
        minAmountUnits: config.reserveUnits,
        maxAmountUnits: 2n ** 255n,
      };
    },

    async resolveSenderAddress(sender) {
      if (!sender.privateKey)
        throw new GiftError(
          "WALLET_KEY_UNAVAILABLE",
          "Your wallet signing key could not be read. No gift was created.",
          503,
        );
      const account = await resolveStellarAccount(sender as any, key);
      return account.address;
    },

    async createEscrow(gift) {
      const derived = await deriveStellarAccount(
        gift.escrow.privateKey,
        String(gift._id),
      );
      return derived.address;
    },

    async submitFunding(sender, gift, kind): Promise<GiftLedgerRecord> {
      if (!sender.privateKey)
        throw new GiftError("WALLET_KEY_UNAVAILABLE", "Your wallet signing key could not be read.", 503);
      const native = kind === "funding_gas";
      const amount = native
        ? formatAmount(BigInt(gift.gasFloatUnits), STELLAR_DECIMALS)
        : gift.amount;
      try {
        return await submitStellarTransfer(
          sender as any,
          key,
          { recipientIdentifier: gift.escrow.address, amount },
          `gift-fund-${native ? "gas" : "amount"}-${String(gift._id)}`,
        );
      } catch (error) {
        if (error instanceof ChainPaymentError) throw error;
        throw new GiftError(
          "GIFT_SUBMIT_FAILED",
          "The Stellar funding transfer could not be submitted.",
          502,
        );
      }
    },

    validateClaimAddress(address: string): string {
      const value = String(address ?? "").trim();
      if (!StrKey.isValidEd25519PublicKey(value))
        throw new GiftError("INVALID_DESTINATION", "Destination wallet is invalid.");
      return value;
    },

    async resolveClaimantAddress(user) {
      if (!user.privateKey)
        throw new GiftError("WALLET_KEY_UNAVAILABLE", "Your wallet signing key could not be read.", 503);
      const account = await resolveStellarAccount(user as any, key);
      return account.address;
    },

    async submitPayout(gift, destination): Promise<GiftLedgerRecord> {
      const owner = { _id: gift._id, privateKey: gift.escrow.privateKey };
      const prior = await ChainTransfer.countDocuments({ userId: gift._id });
      try {
        return await submitStellarTransfer(
          owner,
          key,
          { recipientIdentifier: destination, amount: gift.amount },
          `gift-payout-${String(gift._id)}-${prior + 1}`,
        );
      } catch (error) {
        if (error instanceof ChainPaymentError) throw error;
        throw new GiftError("GIFT_SUBMIT_FAILED", "The Stellar payout could not be submitted.", 502);
      }
    },

    async submitRefund(gift, kind, amount): Promise<GiftLedgerRecord> {
      const owner = { _id: gift._id, privateKey: gift.escrow.privateKey };
      const prior = await ChainTransfer.countDocuments({ userId: gift._id });
      const refundAmount = kind === "refund_amount" ? gift.amount : amount;
      try {
        return await submitStellarTransfer(
          owner,
          key,
          { recipientIdentifier: gift.senderAddress, amount: refundAmount },
          `gift-${kind}-${String(gift._id)}-${prior + 1}`,
        );
      } catch (error) {
        if (error instanceof ChainPaymentError) throw error;
        throw new GiftError("GIFT_SUBMIT_FAILED", "The Stellar refund could not be submitted.", 502);
      }
    },

    async quoteSweep(gift): Promise<string | null> {
      const config = getStellarConfig(key);
      const balance = await getStellarBalanceUnits(config, gift.escrow.address);
      const reserve = BigInt(gift.gasFloatUnits);
      if (balance <= reserve) return null;
      return formatAmount(balance - reserve, STELLAR_DECIMALS);
    },

    async awaitTransfer(transferId, timeoutMs): Promise<GiftAwaitOutcome> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const record = await ChainTransfer.findById(transferId);
        if (!record) return "missing";
        if (record.status === "confirmed") return "confirmed";
        if (record.status === "failed") return "failed";
        try {
          await reconcileStellarTransfer(record);
        } catch {
          // Horizon blip: the next pass reconciles again.
        }
        const fresh = await ChainTransfer.findById(transferId);
        if (fresh?.status === "confirmed") return "confirmed";
        if (fresh?.status === "failed") return "failed";
        if (Date.now() >= deadline) return "pending";
        await new Promise((resolve) => setTimeout(resolve, 2_500));
      }
    },

    async txHashOf(transferId) {
      const record = await ChainTransfer.findById(transferId).select("transactionHash");
      return record?.transactionHash || undefined;
    },

    isRetryableSubmitError(error: unknown): boolean {
      if (error instanceof ChainPaymentError)
        return error.code === "PAYMENT_IN_PROGRESS";
      const message = error instanceof Error ? error.message : String(error);
      return /Another payment|Idempotency-Key already/i.test(message);
    },
  };
}
