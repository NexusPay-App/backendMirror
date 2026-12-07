import { getAddress, isAddress } from "viem";
import { getBotConfig } from "../../config/botchain";
import { BotTransfer } from "../../models/botTransfer";
import type { GiftNetwork } from "../../models/gift";
import { parseAmount } from "../../utils/amounts";
import { resolveBotAccount } from "../botchainWallet";
import {
  GiftError,
  awaitGiftTransfer,
  quoteEscrowSweep,
  resolveEscrowAccount,
  submitEscrowTransfer,
  submitGiftFundingTransfer,
} from "../giftBotEngine";
import type { GiftAdapter, GiftAsset, GiftLedgerRecord } from "./types";

type BotchainNetwork = "botchain" | "botchain-testnet";

function unavailable(message: string, status = 503): GiftError {
  return new GiftError("GIFT_NETWORK_UNAVAILABLE", message, status);
}

/**
 * Botchain adapter: thin wrapper over the battle-tested gift engine. The
 * engine keeps its own BotTransfer ledger, escrow smart accounts and retry
 * semantics; nothing here changes that behaviour.
 */
export function botchainAdapter(network: BotchainNetwork): GiftAdapter {
  return {
    network,
    family: "botchain",

    assertAvailable() {
      const config = getBotConfig(network);
      if (!config.enabled || !config.transfersEnabled)
        throw unavailable("Gifting is temporarily unavailable on this network.");
      if (!config.tokens.USDT)
        throw unavailable("USDT gifting is unavailable on this network.");
    },

    async resolveAsset(tokenSymbol?: string): Promise<GiftAsset> {
      if (tokenSymbol && tokenSymbol !== "USDT")
        throw new GiftError(
          "GIFT_TOKEN_UNAVAILABLE",
          "USDT is the only giftable asset on this network.",
          400,
        );
      const gasFloatUnits = parseAmount(
        process.env.GIFT_BOT_GAS_FLOAT || "0.02",
        18,
      );
      if (gasFloatUnits <= 0n)
        throw new GiftError(
          "GIFT_MISCONFIGURED",
          "Gift network reserve is invalid.",
          503,
        );
      return {
        tokenSymbol: "USDT",
        tokenDecimals: 6,
        nativeSymbol: "BOT",
        nativeDecimals: 18,
        gasFloatUnits: gasFloatUnits.toString(),
        minAmountUnits: 0n,
        // The botchain transfer path enforces no per-payment cap.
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
      const account = await resolveBotAccount(sender as any, network);
      return account.address;
    },

    async createEscrow(gift) {
      await resolveEscrowAccount(gift as any);
      // The engine sends from the derived smart account but keeps the raw
      // key address on the gift — that is the botchain convention.
      return gift.escrow.address;
    },

    async submitFunding(sender, gift, kind): Promise<GiftLedgerRecord> {
      return submitGiftFundingTransfer(
        sender as any,
        gift as any,
        kind === "funding_amount" ? "amount" : "gas",
      );
    },

    validateClaimAddress(address: string): string {
      if (!isAddress(address))
        throw new GiftError("INVALID_DESTINATION", "Destination wallet is invalid.");
      return getAddress(address);
    },

    async resolveClaimantAddress(user) {
      if (!user.privateKey)
        throw new GiftError(
          "WALLET_KEY_UNAVAILABLE",
          "Your wallet signing key could not be read.",
          503,
        );
      const account = await resolveBotAccount(user as any, network, "user");
      return account.address;
    },

    async submitPayout(gift, destination): Promise<GiftLedgerRecord> {
      return submitEscrowTransfer(gift as any, {
        kind: "payout",
        recipient: destination,
        token: "USDT",
        amount: gift.amount,
      });
    },

    async submitRefund(gift, kind, amount): Promise<GiftLedgerRecord> {
      return submitEscrowTransfer(gift as any, {
        kind: kind === "refund_amount" ? "refund-usdt" : "refund-gas",
        recipient: gift.senderAddress,
        token: kind === "refund_amount" ? "USDT" : "BOT",
        amount: kind === "refund_amount" ? gift.amount : amount,
      });
    },

    async quoteSweep(gift): Promise<string | null> {
      const sweep = await quoteEscrowSweep(gift as any);
      if (!sweep || parseAmount(sweep, 18) <= 0n) return null;
      return sweep;
    },

    awaitTransfer: (transferId, timeoutMs) =>
      awaitGiftTransfer(transferId, timeoutMs),

    async txHashOf(transferId) {
      const record = await BotTransfer.findById(transferId).select(
        "transactionHash",
      );
      return record?.transactionHash || undefined;
    },

    isRetryableSubmitError(error: unknown): boolean {
      const message = error instanceof Error ? error.message : String(error);
      return /Another payment|Idempotency-Key already/i.test(message);
    },
  };
}
