import type { Request, Response } from 'express';
import { EarnLedgerError } from '../earn/ledger';
import { EarnRegistryError } from '../earn/registry';
import { EarnRejection } from '../earn/riskControls';
import {
  EARN_DISCLOSURE,
  acknowledgeEarnDisclosure,
  deposit,
  earnDisclosureAckStatus,
  earnStatus,
  getVault,
  history,
  listVaults,
  positions,
  withdraw,
} from '../earn/service';

/**
 * HTTP surface for Earn. Responses are shaped like the rest of the API:
 * `{ success, data }` on the way out and `{ success, error: { code, message } }`
 * on the way in. Provider payloads are never echoed to clients.
 */

function userId(req: Request): string {
  const id = req.user?._id ? String(req.user._id) : '';
  if (!id) {
    const error = new EarnRejection('BETA_ACCESS_REQUIRED', 'Sign in again to continue.', 401);
    throw error;
  }
  return id;
}

function fail(res: Response, error: unknown) {
  if (error instanceof EarnRejection) {
    return res.status(error.status).json({
      success: false,
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof EarnLedgerError) {
    return res.status(error.status).json({
      success: false,
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof EarnRegistryError) {
    return res.status(400).json({
      success: false,
      error: { code: error.code, message: 'This vault is not available.' },
    });
  }
  const status = (error as { status?: number }).status;
  const code = (error as { code?: string }).code;
  const message = error instanceof Error ? error.message : 'Earn request failed';
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return res.status(status).json({
      success: false,
      error: { code: code || 'EARN_REQUEST_FAILED', message },
    });
  }
  if (typeof status === 'number' && status === 503) {
    return res.status(503).json({
      success: false,
      error: { code: code || 'EARN_UNAVAILABLE', message },
    });
  }
  console.error('Earn request failed', {
    requestId: res.locals.requestId,
    errorType: error instanceof Error ? error.name : 'Error',
  });
  return res.status(500).json({
    success: false,
    error: { code: 'EARN_REQUEST_FAILED', message: 'Earn could not complete this request.' },
  });
}

export async function listEarnVaults(req: Request, res: Response) {
  try {
    const assets = typeof req.query.asset === 'string' ? [req.query.asset] : undefined;
    const vaults = await listVaults(assets as any);
    return res.json({ success: true, data: { vaults } });
  } catch (error) {
    return fail(res, error);
  }
}

export async function getEarnVault(req: Request, res: Response) {
  try {
    const vault = await getVault(String(req.params.vaultId));
    return res.json({ success: true, data: { vault } });
  } catch (error) {
    return fail(res, error);
  }
}

export async function listEarnPositions(req: Request, res: Response) {
  try {
    const data = await positions(userId(req));
    return res.json({ success: true, data: { positions: data } });
  } catch (error) {
    return fail(res, error);
  }
}

export async function listEarnHistory(req: Request, res: Response) {
  try {
    const data = await history(userId(req));
    return res.json({ success: true, data: { history: data } });
  } catch (error) {
    return fail(res, error);
  }
}

export async function earnDisclosure(_req: Request, res: Response) {
  return res.json({ success: true, data: EARN_DISCLOSURE });
}

export async function getEarnDisclosureAck(req: Request, res: Response) {
  try {
    const data = await earnDisclosureAckStatus(userId(req));
    return res.json({ success: true, data });
  } catch (error) {
    return fail(res, error);
  }
}

export async function acceptEarnDisclosure(req: Request, res: Response) {
  try {
    const data = await acknowledgeEarnDisclosure(userId(req));
    return res.json({ success: true, data });
  } catch (error) {
    return fail(res, error);
  }
}

export async function earnConfiguration(_req: Request, res: Response) {
  try {
    return res.json({ success: true, data: await earnStatus() });
  } catch (error) {
    return fail(res, error);
  }
}

export async function createEarnDeposit(req: Request, res: Response) {
  try {
    const result = await deposit(userId(req), {
      vaultId: String(req.body?.vaultId || ''),
      amount: typeof req.body?.amount === 'string' ? req.body.amount.trim() : undefined,
      idempotencyKey: req.body?.idempotencyKey,
    });
    return res.status(201).json({ success: true, data: result });
  } catch (error) {
    return fail(res, error);
  }
}

export async function createEarnWithdraw(req: Request, res: Response) {
  try {
    const result = await withdraw(userId(req), {
      vaultId: String(req.body?.vaultId || ''),
      amount: typeof req.body?.amount === 'string' ? req.body.amount.trim() : undefined,
      idempotencyKey: req.body?.idempotencyKey,
    });
    return res.status(201).json({ success: true, data: result });
  } catch (error) {
    return fail(res, error);
  }
}
