import { Router } from 'express';
import { EarnControl } from '../models/earnControl';
import { alertReconciliation, listAlerts } from '../earn/monitoring';
import { earnStatus, reconcile } from '../earn/service';
import { setKillSwitch } from '../earn/riskControls';

/**
 * Admin view for Earn: kill switches, recent alerts, reconciliation and the
 * registry status. Mounted behind the existing administrator + fresh-session
 * controls in `app.ts`.
 */

const router = Router();

const KEY = /^(earn:global|protocol:[a-z0-9-]+|vault:[a-z0-9-]+)$/;

router.get('/controls', async (_req, res) => {
  const controls = await EarnControl.find().sort({ key: 1 }).lean();
  res.json({ success: true, data: { controls } });
});

router.post('/controls', async (req, res) => {
  const key = String(req.body?.key || '');
  const disabled = req.body?.disabled !== false;
  if (!KEY.test(key)) {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_CONTROL', message: 'Unknown control key.' },
    });
  }
  const actor = String(req.user?._id || 'administrator');
  const result = await setKillSwitch(
    key as any,
    disabled,
    actor,
    typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 200) : undefined,
  );
  res.json({ success: true, data: result });
});

router.get('/alerts', (req, res) => {
  const limit = Number(req.query.limit) || 50;
  res.json({ success: true, data: { alerts: listAlerts(limit) } });
});

router.get('/status', async (_req, res) => {
  res.json({ success: true, data: await earnStatus() });
});

router.post('/reconcile', async (_req, res) => {
  try {
    const summary = await reconcile(50);
    res.json({ success: true, data: summary });
  } catch (error) {
    alertReconciliation({ transactionId: 'reconcile', reason: 'Manual reconciliation failed' });
    res.status(503).json({
      success: false,
      error: { code: 'RECONCILE_FAILED', message: 'Reconciliation could not run.' },
    });
  }
});

export default router;
