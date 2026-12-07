import { getSolanaConfig, SOLANA_DECIMALS, type SolanaNetwork } from "../../config/solana";
import { solanaAssets } from "../../config/chainAssets";
import { ChainTransfer } from "../../models/chainTransfer";
import type { GiftNetwork, GiftTokenSymbol } from "../../models/gift";
import { formatAmount, parseAmount } from "../../utils/amounts";
import { ChainPaymentError } from "../chainErrors";
import { GiftError } from "../giftBotEngine";
import { reconcileSolanaTransfer, submitSolanaTransfer } from "../solanaTransfers";
import {
  deriveSolanaAccount,
  getSolanaBalanceUnits,
  resolveSolanaAccount,
} from "../solanaWallet";
import type {
  GiftAdapter,
  GiftAsset,
  GiftAwaitOutcome,
  GiftLedgerRecord,
} from "./types";

type SolanaGiftNetwork = "solana" | "solana-testnet";

function serviceKey(network: SolanaGiftNetwork): SolanaNetwork {
  return network === "solana" ? "mainnet" : "testnet";
}

function unavailable(message: string, status = 503): GiftError {
  return new GiftError("GIFT_NETWORK_UNAVAILABLE", message, status);
}

/**
 * Native Solana transfers must leave the destination account rent-exempt; a
 * fresh escrow receiving less than that fails on-chain. Stables are exempt:
 * the sender pays to create the recipient's token account.
 */
const SOL_RENT_EXEMPT_MIN = 1_000_000n; // 0.001 SOL

export function solanaAdapter(network: SolanaGiftNetwork): GiftAdapter {
  const key = serviceKey(network);

  return {
    network,
    family: "solana",

    assertAvailable() {
      const config = getSolanaConfig(key);
      if (!config.enabled || !config.transfersEnabled)
        throw unavailable("Gifting is temporarily unavailable on this network.");
    },

    async resolveAsset(tokenSymbol?: string): Promise<GiftAsset> {
      const giftable = solanaAssets(key).filter((asset) =>
        (["USDT", "USDC", "SOL"] as string[]).includes(asset.symbol),
      );
      const wanted = (tokenSymbol || "").trim().toUpperCase();
      // Stable-first default; native SOL is the fallback (testnet has no stables).
      const preferred = giftable.find((asset) => asset.symbol === "USDT")
        || giftable.find((asset) => asset.symbol === "USDC")
        || giftable[0];
      const symbol = wanted || preferred?.symbol;
      const asset = symbol ? giftable.find((item) => item.symbol === symbol) : undefined;
      if (!asset)
        throw new GiftError(
          "GIFT_TOKEN_UNAVAILABLE",
          `${symbol || "That asset"} is not giftable on this network.`,
          400,
        );
      const config = getSolanaConfig(key);
      const native = asset.kind === "native";
      const gasFloatUnits = parseAmount(
        process.env.GIFT_SOLANA_GAS_FLOAT || "0.003",
        SOLANA_DECIMALS,
      );
      if (gasFloatUnits <= 0n)
        throw new GiftError("GIFT_MISCONFIGURED", "Gift network reserve is invalid.", 503);
      return {
        tokenSymbol: asset.symbol as GiftTokenSymbol,
        tokenDecimals: asset.decimals,
        nativeSymbol: "SOL",
        nativeDecimals: SOLANA_DECIMALS,
        gasFloatUnits: gasFloatUnits.toString(),
        minAmountUnits: native ? SOL_RENT_EXEMPT_MIN : config.minSendUnits,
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
      const account = await resolveSolanaAccount(sender as any, key);
      return account.address;
    },

    async createEscrow(gift) {
      const derived = await deriveSolanaAccount(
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
        ? formatAmount(BigInt(gift.gasFloatUnits), SOLANA_DECIMALS)
        : gift.amount;
      try {
        return await submitSolanaTransfer(
          sender as any,
          key,
          {
            recipientIdentifier: gift.escrow.address,
            amount,
            asset: native ? "SOL" : gift.tokenSymbol,
          },
          `gift-fund-${native ? "gas" : "amount"}-${String(gift._id)}`,
        );
      } catch (error) {
        if (error instanceof ChainPaymentError) throw error;
        throw new GiftError(
          "GIFT_SUBMIT_FAILED",
          "The Solana funding transfer could not be submitted.",
          502,
        );
      }
    },

    async validateClaimAddress(address: string): Promise<string> {
      const value = String(address ?? "").trim();
      if (!value) throw new GiftError("INVALID_DESTINATION", "Destination wallet is invalid.");
      try {
        // Loaded on demand: the Solana SDK is ESM-only.
        const { PublicKey } = await import("@solana/web3.js");
        return new PublicKey(value).toBase58();
      } catch {
        throw new GiftError("INVALID_DESTINATION", "Destination wallet is invalid.");
      }
    },

    async resolveClaimantAddress(user) {
      if (!user.privateKey)
        throw new GiftError("WALLET_KEY_UNAVAILABLE", "Your wallet signing key could not be read.", 503);
      const account = await resolveSolanaAccount(user as any, key);
      return account.address;
    },

    async submitPayout(gift, destination): Promise<GiftLedgerRecord> {
      const owner = { _id: gift._id, privateKey: gift.escrow.privateKey };
      const prior = await ChainTransfer.countDocuments({ userId: gift._id });
      try {
        return await submitSolanaTransfer(
          owner,
          key,
          {
            recipientIdentifier: destination,
            amount: gift.amount,
            asset: gift.tokenSymbol,
          },
          `gift-payout-${String(gift._id)}-${prior + 1}`,
        );
      } catch (error) {
        if (error instanceof ChainPaymentError) throw error;
        throw new GiftError("GIFT_SUBMIT_FAILED", "The Solana payout could not be submitted.", 502);
      }
    },

    async submitRefund(gift, kind, amount): Promise<GiftLedgerRecord> {
      const owner = { _id: gift._id, privateKey: gift.escrow.privateKey };
      const prior = await ChainTransfer.countDocuments({ userId: gift._id });
      const refundAmount = kind === "refund_amount" ? gift.amount : amount;
      try {
        return await submitSolanaTransfer(
          owner,
          key,
          {
            recipientIdentifier: gift.senderAddress,
            amount: refundAmount,
            asset: kind === "refund_amount" ? gift.tokenSymbol : "SOL",
          },
          `gift-${kind}-${String(gift._id)}-${prior + 1}`,
        );
      } catch (error) {
        if (error instanceof ChainPaymentError) throw error;
        throw new GiftError("GIFT_SUBMIT_FAILED", "The Solana refund could not be submitted.", 502);
      }
    },

    async quoteSweep(gift): Promise<string | null> {
      const config = getSolanaConfig(key);
      const balance = await getSolanaBalanceUnits(config, gift.escrow.address);
      const reserve = BigInt(gift.gasFloatUnits);
      if (balance <= reserve) return null;
      return formatAmount(balance - reserve, SOLANA_DECIMALS);
    },

    async awaitTransfer(transferId, timeoutMs): Promise<GiftAwaitOutcome> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const record = await ChainTransfer.findById(transferId);
        if (!record) return "missing";
        if (record.status === "confirmed") return "confirmed";
        if (record.status === "failed") return "failed";
        try {
          await reconcileSolanaTransfer(record);
        } catch {
          // RPC blip: the next pass reconciles again.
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
