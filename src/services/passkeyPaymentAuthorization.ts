import { createHash, randomUUID } from "node:crypto";
import type { Request } from "express";
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { getAddress, isAddress } from "ethers";
import { Business } from "../models/businessModel";
import { User } from "../models/models";
import { securityStore } from "../models/security";
import { isBotNetwork, type BotNetwork } from "../config/botchain";
import { getBotConfig } from "../config/botchain";
import { getTokenConfig } from "../config/tokens";
import type { Chain, TokenSymbol } from "../types/token";
import { resolveBotAccount } from "./botchainWallet";
import { resolveBotRecipient } from "./botchainTransfers";
import { getStellarConfig } from "../config/stellar";
import { getSolanaConfig } from "../config/solana";
import { findChainAsset } from "../config/chainAssets";
import { resolveStellarAccount } from "./stellarWallet";
import { resolveSolanaAccount } from "./solanaWallet";
import { resolveStellarRecipient } from "./stellarTransfers";
import { resolveSolanaRecipient } from "./solanaTransfers";
import { auditEvent } from "./securityAudit";

type PaymentKind = "send" | "merchant" | "gift";
export class PaymentApprovalError extends Error {}

function networkOf(body: any, fallback?: string) {
  return String(fallback || body.chain || body.chainName || "")
    .trim()
    .toLowerCase();
}

/** `stellar:testnet`, `solana-mainnet`, … → chain + network. */
function nonEvmNetwork(value: string) {
  const [chain, network] = value.split(/[:\-]/);
  if (
    (chain === "stellar" || chain === "solana") &&
    (network === "mainnet" || network === "testnet")
  )
    return { chain, network } as const;
  return null;
}

/** Gift networks name mainnet plainly (`solana`, `stellar`). */
function giftAwareNetwork(value: string) {
  return (
    nonEvmNetwork(value) ??
    (value === "solana" || value === "stellar"
      ? ({ chain: value, network: "mainnet" } as const)
      : null)
  );
}

function termsDigest(
  userId: string,
  kind: PaymentKind,
  body: any,
  recipient: string,
  network?: string,
) {
  const chain = networkOf(body, network);
  const destination =
    kind === "merchant"
      ? String(body.merchantId || "").trim()
      : String(body.recipientIdentifier || "").trim();
  return createHash("sha256")
    .update(
      JSON.stringify([
        "nexuspay-transaction-approval-v1",
        userId,
        kind,
        chain,
        String(body.senderAddress || "").toLowerCase(),
        String(body.tokenSymbol || "").toUpperCase(),
        String(body.amount ?? ""),
        destination,
        // Already normalized by the caller: EVM uses getAddress, Stellar and
        // Solana keep their native address format.
        String(recipient),
        String(body.maxNetworkFee || ""),
      ]),
    )
    .digest("hex");
}

async function resolveEvmRecipient(kind: PaymentKind, body: any) {
  if (kind === "merchant") {
    const business = await Business.findOne({ merchantId: body.merchantId })
      .select("walletAddress")
      .lean();
    if (!business?.walletAddress || !isAddress(business.walletAddress))
      throw new PaymentApprovalError("Merchant wallet is unavailable.");
    return getAddress(business.walletAddress);
  }
  const identifier = String(body.recipientIdentifier || "").trim();
  if (isAddress(identifier) as boolean) return getAddress(identifier);
  const user = identifier.includes("@")
    ? await User.findOne({ email: identifier.toLowerCase() })
        .select("walletAddress")
        .lean()
    : await User.findOne({ phoneNumber: identifier })
        .select("walletAddress")
        .lean();
  if (!user?.walletAddress || !isAddress(user.walletAddress))
    throw new PaymentApprovalError("Recipient wallet is unavailable.");
  return getAddress(user.walletAddress);
}

export async function createPaymentApprovalOptions(
  user: any,
  session: any,
  body: any,
) {
  const kind = body.kind as PaymentKind;
  if (kind !== "send" && kind !== "merchant" && kind !== "gift")
    throw new PaymentApprovalError("Unsupported payment type.");
  const network = networkOf(body);
  const token = String(body.tokenSymbol || "").toUpperCase();
  if (
    !network ||
    String(body.amount || "").length > 100 ||
    !/^(0|[1-9]\d{0,77})(\.\d+)?$/.test(String(body.amount || "")) ||
    Number(body.amount) <= 0 ||
    // Gifts resolve the sender server-side; every other payment binds one.
    (kind !== "gift" &&
      (typeof body.senderAddress !== "string" || !body.senderAddress))
  )
    throw new PaymentApprovalError("Payment details are incomplete.");

  const chainNetwork = nonEvmNetwork(network);
  let recipient: string;
  if (kind === "gift") {
    const giftNetwork = giftAwareNetwork(network);
    const identifier = String(body.recipientIdentifier || "").trim();
    if (!identifier || identifier.length > 254)
      throw new PaymentApprovalError("Gift recipient is incomplete.");
    if (isBotNetwork(network)) {
      const config = getBotConfig(network);
      if (
        !config.enabled ||
        !config.transfersEnabled ||
        !config.tokens[token as keyof typeof config.tokens]
      )
        throw new PaymentApprovalError("This BOT Chain gift is unavailable.");
      if (body.senderAddress) {
        const account = await resolveBotAccount(user, network as BotNetwork);
        if (
          account.address.toLowerCase() !==
          String(body.senderAddress).toLowerCase()
        )
          throw new PaymentApprovalError(
            "Sender wallet does not match your account.",
          );
      }
    } else if (giftNetwork) {
      const config =
        giftNetwork.chain === "stellar"
          ? getStellarConfig(giftNetwork.network)
          : getSolanaConfig(giftNetwork.network);
      if (!config.enabled || !config.transfersEnabled)
        throw new PaymentApprovalError("This network is unavailable for gifts.");
      if (!findChainAsset(giftNetwork.chain, giftNetwork.network, token))
        throw new PaymentApprovalError(
          "This asset is unavailable on the selected network.",
        );
    } else {
      if (!getTokenConfig(network as Chain, token as TokenSymbol))
        throw new PaymentApprovalError(
          "This asset is unavailable on the selected network.",
        );
      if (
        body.senderAddress &&
        (!isAddress(body.senderAddress) ||
          !user.walletAddress ||
          user.walletAddress.toLowerCase() !==
            String(body.senderAddress).toLowerCase())
      )
        throw new PaymentApprovalError(
          "Sender wallet does not match your account.",
        );
    }
    // A gift has no destination yet: the unregistered identifier itself is
    // what the approval binds.
    recipient = identifier;
  } else if (isBotNetwork(network)) {
    const config = getBotConfig(network);
    if (
      !config.enabled ||
      !config.transfersEnabled ||
      !config.tokens[token as keyof typeof config.tokens]
    )
      throw new PaymentApprovalError("This BOT Chain payment is unavailable.");
    const account = await resolveBotAccount(user, network as BotNetwork);
    if (account.address.toLowerCase() !== body.senderAddress.toLowerCase())
      throw new PaymentApprovalError(
        "Sender wallet does not match your account.",
      );
    recipient = await resolveBotRecipient(
      network as BotNetwork,
      kind === "send"
        ? { recipientIdentifier: body.recipientIdentifier }
        : { merchantId: body.merchantId },
    );
  } else if (chainNetwork) {
    const config =
      chainNetwork.chain === "stellar"
        ? getStellarConfig(chainNetwork.network)
        : getSolanaConfig(chainNetwork.network);
    if (!config.enabled || !config.transfersEnabled)
      throw new PaymentApprovalError("This network is unavailable for payments.");
    if (!findChainAsset(chainNetwork.chain, chainNetwork.network, token))
      throw new PaymentApprovalError(
        "This asset is unavailable on the selected network.",
      );
    const account =
      chainNetwork.chain === "stellar"
        ? await resolveStellarAccount(user, chainNetwork.network)
        : await resolveSolanaAccount(user, chainNetwork.network);
    if (account.address !== body.senderAddress)
      throw new PaymentApprovalError(
        "Sender wallet does not match your account.",
      );
    recipient =
      chainNetwork.chain === "stellar"
        ? await resolveStellarRecipient(chainNetwork.network, {
            recipientIdentifier: body.recipientIdentifier,
          })
        : await resolveSolanaRecipient(chainNetwork.network, {
            recipientIdentifier: body.recipientIdentifier,
          });
  } else {
    if (!getTokenConfig(network as Chain, token as TokenSymbol))
      throw new PaymentApprovalError(
        "This asset is unavailable on the selected network.",
      );
    if (
      !isAddress(body.senderAddress) ||
      !user.walletAddress ||
      user.walletAddress.toLowerCase() !== body.senderAddress.toLowerCase()
    )
      throw new PaymentApprovalError(
        "Sender wallet does not match your account.",
      );
    recipient = await resolveEvmRecipient(kind, body);
    if (!isAddress(recipient))
      throw new PaymentApprovalError("Recipient wallet is invalid.");
    recipient = getAddress(recipient);
  }

  const store = await securityStore();
  const credentials = await store.Credential.find({
    principalId: String(user._id),
    scope: "customer",
  }).lean();
  if (!credentials.length)
    throw new PaymentApprovalError(
      "Set up a passkey before using it to approve payments.",
    );

  const challengeId = randomUUID();
  const expiresAt = new Date(Date.now() + 120_000);
  // Let SimpleWebAuthn generate the challenge and persist exactly what it hands
  // the authenticator. Re-encoding a locally generated string diverges from the
  // value the client signs, which rejects every payment approval.
  const options = await generateAuthenticationOptions({
    rpID: process.env.WEBAUTHN_RP_ID || "localhost",
    userVerification: "required",
    allowCredentials: credentials.map((credential) => ({
      id: credential._id,
      transports: credential.transports,
    })),
  });
  await store.Challenge.create({
    _id: challengeId,
    principalId: String(user._id),
    scope: "customer",
    purpose: "transaction",
    sessionRef: session._id,
    challenge: options.challenge,
    transactionDigest: termsDigest(
      String(user._id),
      kind,
      body,
      recipient,
      network,
    ),
    transactionKind: kind,
    transactionRecipient: recipient,
    expiresAt,
  });
  return {
    challengeId,
    options,
    recipientAddress: recipient,
    expiresAt,
  };
}

export async function verifyPaymentApproval(
  req: Request,
  kind: PaymentKind,
  network?: string,
) {
  const approval = req.body?.passkeyApproval;
  if (
    !approval ||
    typeof approval.challengeId !== "string" ||
    !approval.response?.id
  )
    return null;
  const store = await securityStore();
  const filter = {
    _id: approval.challengeId,
    principalId: String(req.user._id),
    scope: "customer",
    purpose: "transaction",
    transactionKind: kind,
    sessionRef: req.authSession._id,
    expiresAt: { $gt: new Date() },
  };
  const challenge = await store.Challenge.findOne(filter).lean();
  if (
    !challenge?.transactionRecipient ||
    !challenge.transactionDigest ||
    challenge.transactionDigest !==
      termsDigest(
        String(req.user._id),
        kind,
        req.body,
        challenge.transactionRecipient,
        network,
      )
  )
    return null;
  const consumed = await store.Challenge.findOneAndDelete(filter).lean();
  if (!consumed) return null;
  const credential = await store.Credential.findOne({
    _id: String(approval.response.id),
    principalId: String(req.user._id),
    scope: "customer",
  });
  if (!credential) return null;
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response: approval.response,
      expectedChallenge: consumed.challenge,
      expectedOrigin: process.env.APP_ORIGIN || "http://localhost:3000",
      expectedRPID: process.env.WEBAUTHN_RP_ID || "localhost",
      requireUserVerification: true,
      credential: {
        id: credential._id,
        publicKey: new Uint8Array(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports,
      },
    });
  } catch (error) {
    // Library assertions (challenge, origin, RP ID, user verification, counter)
    // throw instead of returning verified:false. Treat them as a rejected
    // approval so the caller answers 401 rather than a generic server error.
    console.warn("Passkey payment approval rejected:", {
      reason: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
  if (!result.verified) return null;
  const updated = await store.Credential.updateOne(
    { _id: credential._id, counter: credential.counter },
    { $set: { counter: result.authenticationInfo.newCounter } },
  );
  if (!updated.matchedCount) return null;
  await auditEvent({
    source: "server",
    action: "account.payment.passkey_authorized",
    actorId: String(req.user._id),
    outcome: "success",
    severity: "high",
    detail: kind,
  });
  return { recipientAddress: String(consumed.transactionRecipient) };
}
