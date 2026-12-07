import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate } from '../middleware/auth';
import { authorizeTonPayment } from '../middleware/tonPaymentAuthorization';
import { getTonConfig, isTonNetwork, tonCapabilities } from '../config/ton';
import { getTonBalances, resolveTonAccount } from '../services/tonWallet';
import {
  publicTonTransfer,
  quoteTonTransfer,
  reconcileTonTransfer,
  submitTonTransfer,
} from '../services/tonTransfers';
import { TonTransfer } from '../models/tonTransfer';
import { tonPaymentError } from '../services/tonErrors';

const router = Router();

/** Server-side diagnosis only: never echo provider payloads to clients. */
function logTonRouteFailure(scope: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const safe = message.replace(/https?:\/\/\S+/g, '[url]').slice(0, 300);
  console.error(`[ton:${scope}]`, error instanceof Error ? error.name : 'Error', safe);
}

router.get('/networks', (_req, res) =>
  res.json({ success: true, data: tonCapabilities() }),
);

router.use(authenticate);

router.use('/:network', (req, res, next) => {
  const network = String(req.params.network);
  if (!isTonNetwork(network) || !getTonConfig(network).enabled)
    return void res.status(503).json({
      success: false,
      error: { code: 'NETWORK_UNAVAILABLE', message: 'This TON network is not enabled' },
    });
  res.locals.network = network;
  next();
});

router.get('/:network/account', async (req, res) => {
  try {
    res.json({
      success: true,
      data: await resolveTonAccount(req.user, res.locals.network),
    });
  } catch (error) {
    logTonRouteFailure('account', error);
    const failure = tonPaymentError(error);
    res.status(failure.status).json({
      success: false,
      error: { code: failure.code, message: failure.message },
    });
  }
});

router.get('/:network/balances', async (req, res) => {
  try {
    const account = await resolveTonAccount(req.user, res.locals.network);
    res.json({
      success: true,
      data: await getTonBalances(res.locals.network, account.address),
    });
  } catch (error) {
    logTonRouteFailure('balances', error);
    const failure = tonPaymentError(error);
    res.status(failure.status).json({
      success: false,
      error: { code: failure.code, message: failure.message },
    });
  }
});

router.post(
  '/:network/quote',
  rateLimit({
    windowMs: 60_000,
    limit: 15,
    keyGenerator: req => String(req.user._id),
  }),
  async (req, res) => {
    if (
      typeof req.body?.amount !== 'string' ||
      (!req.body.recipientIdentifier && !req.body.merchantId) ||
      (req.body.recipientIdentifier !== undefined &&
        (typeof req.body.recipientIdentifier !== 'string' ||
          req.body.recipientIdentifier.length > 254))
    )
      return void res.status(400).json({
        success: false,
        error: { code: 'INVALID_PAYMENT', message: 'Supply a recipient and amount.' },
      });
    try {
      const data = await quoteTonTransfer(req.user, res.locals.network, {
        recipientIdentifier: req.body.recipientIdentifier,
        merchantId: req.body.merchantId,
        amount: req.body.amount,
      });
      res.set('Cache-Control', 'no-store').json({ success: true, data });
    } catch (error) {
      logTonRouteFailure('quote', error);
      const failure = tonPaymentError(error);
      res.status(failure.status).json({
        success: false,
        error: { code: failure.code, message: failure.message },
      });
    }
  },
);

router.post(
  '/:network/transfers',
  rateLimit({
    windowMs: 60_000,
    limit: 5,
    keyGenerator: req => String(req.user._id),
  }),
  authorizeTonPayment,
  async (req, res) => {
    try {
      const record = await submitTonTransfer(
        req.user,
        res.locals.network,
        {
          recipientIdentifier: req.body?.recipientIdentifier,
          merchantId: req.body?.merchantId,
          amount: String(req.body?.amount ?? ''),
          memo: req.body?.memo,
          senderAddress: req.body?.senderAddress,
          expectedRecipientAddress: req.body?.expectedRecipientAddress,
        },
        req.get('Idempotency-Key') || '',
      );
      res
        .status(record.status === 'confirmed' ? 200 : 202)
        .json({ success: true, data: publicTonTransfer(record) });
    } catch (error) {
      logTonRouteFailure('transfers', error);
      const failure = tonPaymentError(error);
      res.status(failure.status).json({
        success: false,
        error: { code: failure.code, message: failure.message },
      });
    }
  },
);

router.get('/:network/transfers', async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const direction =
    req.query.direction === 'incoming' || req.query.direction === 'outgoing'
      ? { direction: req.query.direction }
      : {};
  const records = await TonTransfer.find({
    userId: req.user._id,
    network: res.locals.network,
    ...direction,
  })
    .sort({ createdAt: -1 })
    .limit(limit);
  res.json({ success: true, data: records.map(publicTonTransfer) });
});

router.get('/:network/transfers/:id', async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(String(req.params.id)))
    return void res.status(400).json({ success: false, message: 'Invalid payment ID' });
  const record = await TonTransfer.findOne({
    _id: req.params.id,
    userId: req.user._id,
    network: res.locals.network,
  });
  if (!record)
    return void res.status(404).json({ success: false, message: 'Payment not found' });
  res.json({
    success: true,
    data: publicTonTransfer(await reconcileTonTransfer(record)),
  });
});

export default router;
