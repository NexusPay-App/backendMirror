import { Router } from "express";
import rateLimit from "express-rate-limit";
import { authenticate } from "../middleware/auth";
import { persistentLimit } from "../middleware/securityControls";
import { botPaymentLimiter } from "../middleware/botPaymentLimiter";
import {
  claimExternal,
  claimWallet,
  createGiftHandler,
  giftLookup,
  giftNetworks,
  listMyGifts,
} from "../controllers/giftController";

const router = Router();

const lookupLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: "RATE_LIMITED",
      message: "Too many requests. Wait a moment and try again.",
    },
  },
});

const claimLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: "RATE_LIMITED",
      message: "Too many claim attempts. Wait a moment and try again.",
    },
  },
});

router.get("/", authenticate, listMyGifts);
router.get("/networks", giftNetworks);
router.get("/lookup", lookupLimiter, giftLookup);
router.post("/", authenticate, persistentLimit("gift-create", 10), createGiftHandler);
router.post(
  "/claim/external",
  claimLimiter,
  persistentLimit("gift-claim", 30),
  claimExternal,
);
router.post(
  "/claim/wallet",
  authenticate,
  botPaymentLimiter,
  claimWallet,
);

export default router;
