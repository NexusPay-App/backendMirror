import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate } from '../middleware/auth';
import { isAdmin } from '../middleware/roleMiddleware';
import { ChainPaymentError } from '../services/chainErrors';
import { STOCK_ATTESTATION, STOCK_DISCLOSURE } from './compliance';
import {
  recordStockConsent,
  requireStockConsent,
  stockConsentState,
} from './consent';
import { stockTradingStatus, setStockTradingEnabled } from './controls';
import { stockCorporateActions, corporateActionAlertHours, pollCorporateActions } from './corporateActions';
import { getStockBalances, getStockMarket, verifyStockRegistry } from './market';
import { authorizeStockOrder } from './orderAuth';
import {
  publicStockOrder,
  quoteStockOrder,
  reconcileStaleStockOrders,
  reconcileStockOrder,
  submitStockOrder,
  type StockOrderInput,
} from './stockOrders';
import { STOCK_ACTIVE_STATUSES, StockOrder } from './stockOrder';
import { STABLE_COINS, STOCKS_ENABLED_LABEL, stocksEnabled } from './solanaAssets.config';

const router = Router();

function fail(res: any, error: unknown, scope: string) {
  if (error instanceof ChainPaymentError)
    return void res
      .status(error.status)
      .json({ success: false, error: { code: error.code, message: error.message } });
  const message = error instanceof Error ? error.message : String(error);
  const safe = message.replace(/https?:\/\/\S+/g, '[url]').slice(0, 300);
  console.error(`[stocks:${scope}]`, error instanceof Error ? error.name : 'Error', safe);
  res.status(503).json({
    success: false,
    error: {
      code: 'STOCKS_UNAVAILABLE',
      message: 'Tokenized stocks are temporarily unavailable. Nothing was submitted.',
    },
  });
}

function gate(res: any): boolean {
  if (stocksEnabled()) return true;
  res.status(503).json({
    success: false,
    error: {
      code: 'STOCKS_DISABLED',
      message: `${STOCKS_ENABLED_LABEL} is switched off on this deployment.`,
    },
  });
  return false;
}

function readInput(body: any): StockOrderInput {
  return {
    symbol: String(body?.symbol ?? '').trim(),
    side: body?.side,
    stablecoin: String(body?.stablecoin ?? 'USDC').trim().toUpperCase(),
    amount: String(body?.amount ?? '').trim(),
    slippageBps:
      body?.slippageBps === undefined ? undefined : Number(body.slippageBps),
    minOutAmount:
      typeof body?.minOutAmount === 'string' ? body.minOutAmount : undefined,
  };
}

/** Edge-verified request context used by the region and consent controls. */
function requestContext(req: any) {
  return { headers: req.headers, ip: req.ip };
}

// Public: the disclosure the UI must show before the first check-in.
router.get('/disclosure', (_req, res) =>
  res.json({
    success: true,
    data: {
      ...STOCK_DISCLOSURE,
      attestation: STOCK_ATTESTATION,
      enabled: stocksEnabled(),
    },
  }),
);

// Public: whether check-in and check-out are open (operator kill switch).
router.get('/status', async (_req, res) => {
  try {
    const trading = await stockTradingStatus();
    res.set('Cache-Control', 'no-store').json({
      success: true,
      data: {
        ...trading,
        enabled: trading.enabled && stocksEnabled(),
        stocksEnabled: stocksEnabled(),
        stagingMode: process.env.STOCKS_STAGING_MODE === 'true',
      },
    });
  } catch (error) {
    fail(res, error, 'status');
  }
});

router.use(authenticate);

router.get('/consent', async (req, res) => {
  try {
    res
      .set('Cache-Control', 'no-store')
      .json({ success: true, data: await stockConsentState(req.user._id) });
  } catch (error) {
    fail(res, error, 'consent');
  }
});

router.post(
  '/consent',
  rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: req => String(req.user._id) }),
  async (req, res) => {
    if (!gate(res)) return;
    try {
      const state = await recordStockConsent(req.user._id, req.body, {
        ip: req.ip,
        country: undefined,
        userAgent: req.get('user-agent') || '',
      });
      res.status(201).json({ success: true, data: state });
    } catch (error) {
      fail(res, error, 'consent');
    }
  },
);

router.get('/assets', async (_req, res) => {
  if (!gate(res)) return;
  try {
    res
      .set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60')
      .json({
        success: true,
        data: {
          network: 'mainnet',
          stablecoins: Object.values(STABLE_COINS).map(item => ({
            symbol: item.symbol,
            name: item.name,
            decimals: item.decimals,
          })),
          trading: await stockTradingStatus(),
          assets: await getStockMarket(),
        },
      });
  } catch (error) {
    fail(res, error, 'assets');
  }
});

router.get('/balances', async (req, res) => {
  if (!gate(res)) return;
  try {
    res.json({ success: true, data: await getStockBalances(req.user) });
  } catch (error) {
    fail(res, error, 'balances');
  }
});

router.get('/corporate-actions', async (_req, res) => {
  try {
    res
      .set('Cache-Control', 'no-store')
      .json({
        success: true,
        data: {
          alertHours: corporateActionAlertHours(),
          checkedAt: new Date().toISOString(),
          actions: await stockCorporateActions(),
        },
      });
  } catch (error) {
    fail(res, error, 'corporate-actions');
  }
});

router.post(
  '/quote',
  rateLimit({ windowMs: 60_000, limit: 20, keyGenerator: req => String(req.user._id) }),
  async (req, res) => {
    if (!gate(res)) return;
    try {
      const data = await quoteStockOrder(
        req.user,
        readInput(req.body),
        requestContext(req),
      );
      res.set('Cache-Control', 'no-store').json({ success: true, data });
    } catch (error) {
      fail(res, error, 'quote');
    }
  },
);

router.post(
  '/orders',
  rateLimit({ windowMs: 60_000, limit: 5, keyGenerator: req => String(req.user._id) }),
  authorizeStockOrder,
  async (req, res) => {
    if (!gate(res)) return;
    try {
      const record = await submitStockOrder(
        req.user,
        readInput(req.body),
        req.get('Idempotency-Key') || '',
        requestContext(req),
      );
      res
        .status(record.status === 'confirmed' ? 200 : 202)
        .json({ success: true, data: publicStockOrder(record) });
    } catch (error) {
      fail(res, error, 'orders');
    }
  },
);

// A user may only ever read their own orders.
router.get('/orders', async (req, res) => {
  if (!gate(res)) return;
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const status =
    typeof req.query.status === 'string' && req.query.status
      ? { status: req.query.status }
      : {};
  const records = await StockOrder.find({ userId: req.user._id, ...status })
    .sort({ createdAt: -1 })
    .limit(limit);
  res.json({ success: true, data: records.map(publicStockOrder) });
});

router.get('/orders/:id', async (req, res) => {
  if (!gate(res)) return;
  if (!/^[a-f\d]{24}$/i.test(String(req.params.id)))
    return void res.status(400).json({ success: false, message: 'Invalid order ID' });
  const record = await StockOrder.findOne({ _id: req.params.id, userId: req.user._id });
  if (!record)
    return void res.status(404).json({ success: false, message: 'Order not found' });
  res.json({
    success: true,
    data: publicStockOrder(await reconcileStockOrder(record)),
  });
});

// Diagnostic: re-checks every ticker's mint against the issuer and the chain.
router.get('/registry', async (_req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json({
      success: true,
      data: await verifyStockRegistry(),
    });
  } catch (error) {
    fail(res, error, 'registry');
  }
});

/**
 * Operator view: every order, filterable, plus how many are stuck. Read-only —
 * reconciliation is the only mutation and it is triggered deliberately.
 */
router.get('/admin/orders', isAdmin, async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const filter: Record<string, unknown> = {};
  if (typeof req.query.status === 'string' && req.query.status)
    filter.status = req.query.status;
  if (typeof req.query.symbol === 'string' && req.query.symbol)
    filter.symbol = req.query.symbol.toUpperCase();
  if (typeof req.query.userId === 'string' && req.query.userId)
    filter.userId = req.query.userId;

  const [records, stuck] = await Promise.all([
    StockOrder.find(filter).sort({ createdAt: -1 }).limit(limit).lean<any[]>(),
    StockOrder.countDocuments({ status: { $in: [...STOCK_ACTIVE_STATUSES] } }),
  ]);
  res
    .set('Cache-Control', 'no-store')
    .json({ success: true, data: { stuck, orders: records.map(publicStockOrder) } });
});

router.post('/admin/reconcile', isAdmin, async (req, res) => {
  try {
    const result = await reconcileStaleStockOrders({
      olderThanMs: Number(req.body?.olderThanMs) || undefined,
    });
    res.json({ success: true, data: result });
  } catch (error) {
    fail(res, error, 'admin-reconcile');
  }
});

router.post('/admin/corporate-actions/poll', isAdmin, async (_req, res) => {
  try {
    res.json({ success: true, data: { alerted: await pollCorporateActions() } });
  } catch (error) {
    fail(res, error, 'admin-corporate-actions');
  }
});

router.post('/admin/kill-switch', isAdmin, async (req, res) => {
  if (typeof req.body?.enabled !== 'boolean')
    return void res.status(400).json({
      success: false,
      error: {
        code: 'INVALID_PAYMENT',
        message: 'Send { enabled: true | false } to change the switch.',
      },
    });
  try {
    const status = await setStockTradingEnabled(req.body.enabled, {
      reason: typeof req.body.reason === 'string' ? req.body.reason.slice(0, 200) : undefined,
      actorId: String(req.user._id),
    });
    console.warn('[stocks:kill-switch]', status.enabled ? 'OPEN' : 'PAUSED', {
      actorId: String(req.user._id),
      reason: status.reason,
    });
    res.json({ success: true, data: status });
  } catch (error) {
    fail(res, error, 'kill-switch');
  }
});

// Ensures a user with no consent row cannot reach an order at any path.
router.get('/eligibility', async (req, res) => {
  try {
    const consent = await requireStockConsent(req.user._id);
    res.json({ success: true, data: { consent } });
  } catch (error) {
    fail(res, error, 'eligibility');
  }
});

export default router;
