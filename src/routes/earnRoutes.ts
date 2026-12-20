import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate } from '../middleware/auth';
import {
  acceptEarnDisclosure,
  createEarnDeposit,
  createEarnWithdraw,
  earnConfiguration,
  earnDisclosure,
  getEarnDisclosureAck,
  getEarnVault,
  listEarnHistory,
  listEarnPositions,
  listEarnVaults,
} from '../controllers/earnController';

const router = Router();

/**
 * Money-moving Earn endpoints are limited per client. The limit also covers
 * repeated confirmation attempts, which is the brute-force surface for a
 * stolen session.
 */
const moneyLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 12,
  keyGenerator: (req) => String(req.user?._id || 'anonymous'),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'EARN_RATE_LIMITED',
      message: 'Too many Earn attempts. Wait a few minutes and try again.',
    },
  },
});

router.use(authenticate);
router.get('/vaults', listEarnVaults);
router.get('/vaults/:vaultId', getEarnVault);
router.get('/positions', listEarnPositions);
router.get('/history', listEarnHistory);
router.get('/status', earnConfiguration);
router.get('/disclosure', earnDisclosure);
router.get('/disclosure/ack', getEarnDisclosureAck);
router.post('/disclosure/ack', acceptEarnDisclosure);
router.post('/deposit', moneyLimiter, createEarnDeposit);
router.post('/withdraw', moneyLimiter, createEarnWithdraw);

export default router;
