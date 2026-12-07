import { Router } from "express";
import rateLimit from "express-rate-limit";
import { botPaymentLimiter } from "../middleware/botPaymentLimiter";
import { authorizeBotPayment } from "../middleware/paymentAuthorization";
import { authenticate } from "../middleware/auth";
import {
  botCapabilities,
  isBotNetwork,
  getBotConfig,
} from "../config/botchain";
import {
  resolveBotAccount,
  getBotBalances,
  quoteMaxBotTransfer,
  quoteBotTransfer,
} from "../services/botchainWallet";
import {
  submitBotTransfer,
  reconcileBotTransfer,
  publicBotTransfer,
  resolveBotRecipient,
} from "../services/botchainTransfers";
import { BotTransfer } from "../models/botTransfer";
import { botPaymentError } from "../services/botchainErrors";
const router = Router();

/** Server-side diagnosis only: never echo provider payloads to clients. */
function logBotRouteFailure(scope: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const safe = message.replace(/https?:\/\/\S+/g, "[url]").slice(0, 300);
  console.error(`[botchain:${scope}]`, error instanceof Error ? error.name : "Error", safe);
}

router.get("/networks", (_req, res) =>
  res.json({ success: true, data: botCapabilities() }),
);
router.use(authenticate);
router.use("/:network", (req, res, next) => {
  const network = String(req.params.network);
  if (!isBotNetwork(network) || !getBotConfig(network).enabled)
    return res.status(503).json({
      success: false,
      error: {
        code: "NETWORK_UNAVAILABLE",
        message: "This BOT network is not enabled",
      },
    });
  res.locals.network = network;
  next();
});
router.get("/:network/account", async (req, res) =>
  res.json({
    success: true,
    data: await resolveBotAccount(req.user, res.locals.network),
  }),
);
router.get("/:network/balances", async (req, res) => {
  const account = await resolveBotAccount(req.user, res.locals.network);
  res.json({
    success: true,
    data: {
      ...account,
      balances: await getBotBalances(res.locals.network, account.address),
      lastUpdated: new Date().toISOString(),
    },
  });
});
router.post(
  "/:network/max",
  rateLimit({
    windowMs: 60_000,
    limit: 10,
    keyGenerator: (req) => String(req.user._id),
  }),
  async (req, res) => {
    if (
      typeof req.body.recipientIdentifier !== "string" ||
      req.body.recipientIdentifier.length > 254
    )
      return res
        .status(400)
        .json({ success: false, message: "Enter a valid recipient first." });
    try {
      const network = res.locals.network;
      const account = await resolveBotAccount(req.user, network);
      const recipient = await resolveBotRecipient(network, {
        recipientIdentifier: req.body.recipientIdentifier,
      });
      const data = await quoteMaxBotTransfer(
        network,
        req.user.privateKey,
        account.address,
        recipient,
      );
      res.set("Cache-Control", "no-store").json({ success: true, data });
    } catch (error) {
      logBotRouteFailure("max", error);
      const failure = botPaymentError(error);
      res.status(failure.status).json({
        success: false,
        error: { code: failure.code, message: failure.message },
      });
    }
  },
);
router.post(
  "/:network/quote",
  rateLimit({
    windowMs: 60_000,
    limit: 15,
    keyGenerator: (req) => String(req.user._id),
  }),
  async (req, res) => {
    if (
      (!req.body.merchantId &&
        (typeof req.body.recipientIdentifier !== "string" ||
          req.body.recipientIdentifier.length > 254)) ||
      (req.body.merchantId !== undefined &&
        (typeof req.body.merchantId !== "string" ||
          req.body.merchantId.length > 100 ||
          req.body.tokenSymbol !== "USDT")) ||
      typeof req.body.amount !== "string" ||
      !["BOT", "USDT"].includes(req.body.tokenSymbol)
    )
      return res.status(400).json({
        success: false,
        message: "Supply a recipient, amount and supported token.",
      });
    try {
      const network = res.locals.network;
      const account = await resolveBotAccount(req.user, network);
      const recipient = await resolveBotRecipient(network, {
        recipientIdentifier: req.body.recipientIdentifier,
        merchantId: req.body.merchantId,
      });
      const data = await quoteBotTransfer(
        network,
        req.user.privateKey,
        account.address,
        recipient,
        req.body.tokenSymbol,
        req.body.amount,
      );
      res.json({ success: true, data });
    } catch (error) {
      logBotRouteFailure("quote", error);
      const failure = botPaymentError(error);
      res.status(failure.status).json({
        success: false,
        error: { code: failure.code, message: failure.message },
      });
    }
  },
);
router.post(
  "/:network/transfers",
  botPaymentLimiter,
  authorizeBotPayment,
  async (req, res) => {
    try {
      const record = await submitBotTransfer(
        req.user,
        res.locals.network,
        {
          ...req.body,
          expectedRecipientAddress: res.locals.transactionRecipientAddress,
        },
        req.get("Idempotency-Key") || "",
      );
      res
        .status(record.status === "confirmed" ? 200 : 202)
        .json({ success: true, data: publicBotTransfer(record) });
    } catch (error) {
      logBotRouteFailure("transfers", error);
      const failure = botPaymentError(error);
      res.status(failure.status).json({
        success: false,
        error: { code: failure.code, message: failure.message },
      });
    }
  },
);
router.get("/:network/transfers", async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const direction =
    req.query.direction === "incoming" || req.query.direction === "outgoing"
      ? { direction: req.query.direction }
      : {};
  const records = await BotTransfer.find({
    userId: req.user._id,
    network: res.locals.network,
    ...direction,
  })
    .sort({ createdAt: -1 })
    .limit(limit);
  res.json({ success: true, data: records.map(publicBotTransfer) });
});
router.get("/:network/transfers/:id", async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(String(req.params.id)))
    return res
      .status(400)
      .json({ success: false, message: "Invalid payment ID" });
  const record = await BotTransfer.findOne({
    _id: req.params.id,
    userId: req.user._id,
    network: res.locals.network,
  });
  if (!record)
    return res
      .status(404)
      .json({ success: false, message: "Payment not found" });
  res.json({
    success: true,
    data: publicBotTransfer(await reconcileBotTransfer(record)),
  });
});
export default router;
