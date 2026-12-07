import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate } from '../middleware/auth';
import { authorizeChainPayment } from '../middleware/chainPaymentAuthorization';
import { chainCapabilities, isChainId, isChainNetwork } from '../services/chainCapabilities';
import { getStellarConfig, type StellarNetwork } from '../config/stellar';
import { getSolanaConfig, type SolanaNetwork } from '../config/solana';
import { getStellarBalances, resolveStellarAccount } from '../services/stellarWallet';
import {
  publicStellarTransfer,
  quoteStellarTransfer,
  reconcileStellarTransfer,
  submitStellarTransfer,
} from '../services/stellarTransfers';
import { getSolanaBalances, resolveSolanaAccount } from '../services/solanaWallet';
import {
  publicSolanaTransfer,
  quoteSolanaTransfer,
  reconcileSolanaTransfer,
  submitSolanaTransfer,
} from '../services/solanaTransfers';
import { ChainTransfer } from '../models/chainTransfer';
import { chainPaymentError, type ChainId } from '../services/chainErrors';

const router = Router();

/** Server-side diagnosis only: never echo provider payloads to clients. */
function logFailure(scope: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const safe = message.replace(/https?:\/\/\S+/g, '[url]').slice(0, 300);
  console.error(`[chains:${scope}]`, error instanceof Error ? error.name : 'Error', safe);
}

function enabled(chain: ChainId, network: string): boolean {
  return chain === 'stellar'
    ? getStellarConfig(network).enabled
    : getSolanaConfig(network).enabled;
}

router.get('/networks', (_req, res) => res.json({ success: true, data: chainCapabilities() }));

router.use(authenticate);

router.use('/:chain/:network', (req, res, next) => {
  const chain = String(req.params.chain);
  const network = String(req.params.network);
  if (!isChainId(chain) || !isChainNetwork(network) || !enabled(chain, network))
    return void res.status(503).json({
      success: false,
      error: {
        code: 'NETWORK_UNAVAILABLE',
        message: 'This network is not enabled on this deployment',
      },
    });
  res.locals.chain = chain;
  res.locals.network = network;
  next();
});

router.get('/:chain/:network/account', async (req, res) => {
  const chain = res.locals.chain as ChainId;
  try {
    const data =
      chain === 'stellar'
        ? await resolveStellarAccount(req.user, res.locals.network)
        : await resolveSolanaAccount(req.user, res.locals.network);
    res.json({ success: true, data });
  } catch (error) {
    logFailure('account', error);
    const failure = chainPaymentError(chain, error);
    res
      .status(failure.status)
      .json({ success: false, error: { code: failure.code, message: failure.message } });
  }
});

router.get('/:chain/:network/balances', async (req, res) => {
  const chain = res.locals.chain as ChainId;
  try {
    const data =
      chain === 'stellar'
        ? await getStellarBalances(
            res.locals.network,
            (await resolveStellarAccount(req.user, res.locals.network)).address,
          )
        : await getSolanaBalances(
            res.locals.network,
            (await resolveSolanaAccount(req.user, res.locals.network)).address,
          );
    res.json({ success: true, data });
  } catch (error) {
    logFailure('balances', error);
    const failure = chainPaymentError(chain, error);
    res
      .status(failure.status)
      .json({ success: false, error: { code: failure.code, message: failure.message } });
  }
});

router.post(
  '/:chain/:network/quote',
  rateLimit({ windowMs: 60_000, limit: 15, keyGenerator: req => String(req.user._id) }),
  async (req, res) => {
    const chain = res.locals.chain as ChainId;
    const network = res.locals.network as StellarNetwork | SolanaNetwork;
    if (
      typeof req.body?.amount !== 'string' ||
      typeof req.body?.recipientIdentifier !== 'string' ||
      !req.body.recipientIdentifier.trim() ||
      req.body.recipientIdentifier.length > 254
    )
      return void res.status(400).json({
        success: false,
        error: { code: 'INVALID_PAYMENT', message: 'Supply a recipient and amount.' },
      });
    try {
      const data =
        chain === 'stellar'
          ? await quoteStellarTransfer(req.user, network as StellarNetwork, {
              recipientIdentifier: req.body.recipientIdentifier,
              amount: req.body.amount,
              asset: typeof req.body.asset === 'string' ? req.body.asset : undefined,
            })
          : await quoteSolanaTransfer(req.user, network as SolanaNetwork, {
              recipientIdentifier: req.body.recipientIdentifier,
              amount: req.body.amount,
              asset: typeof req.body.asset === 'string' ? req.body.asset : undefined,
            });
      res.set('Cache-Control', 'no-store').json({ success: true, data });
    } catch (error) {
      logFailure('quote', error);
      const failure = chainPaymentError(chain, error);
      res
        .status(failure.status)
        .json({ success: false, error: { code: failure.code, message: failure.message } });
    }
  },
);

router.post(
  '/:chain/:network/transfers',
  rateLimit({ windowMs: 60_000, limit: 5, keyGenerator: req => String(req.user._id) }),
  authorizeChainPayment,
  async (req, res) => {
    const chain = res.locals.chain as ChainId;
    const network = res.locals.network as StellarNetwork | SolanaNetwork;
    try {
      const input = {
        recipientIdentifier: req.body?.recipientIdentifier,
        amount: String(req.body?.amount ?? ''),
        asset: typeof req.body?.asset === 'string' ? req.body.asset : undefined,
        memo: req.body?.memo,
        senderAddress: req.body?.senderAddress,
        expectedRecipientAddress: req.body?.expectedRecipientAddress,
      };
      const record =
        chain === 'stellar'
          ? await submitStellarTransfer(
              req.user,
              network as StellarNetwork,
              input,
              req.get('Idempotency-Key') || '',
            )
          : await submitSolanaTransfer(
              req.user,
              network as SolanaNetwork,
              input,
              req.get('Idempotency-Key') || '',
            );
      res.status(record.status === 'confirmed' ? 200 : 202).json({
        success: true,
        data: chain === 'stellar' ? publicStellarTransfer(record) : publicSolanaTransfer(record),
      });
    } catch (error) {
      logFailure('transfers', error);
      const failure = chainPaymentError(chain, error);
      res
        .status(failure.status)
        .json({ success: false, error: { code: failure.code, message: failure.message } });
    }
  },
);

router.get('/:chain/:network/transfers', async (req, res) => {
  const chain = res.locals.chain as ChainId;
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const direction =
    req.query.direction === 'incoming' || req.query.direction === 'outgoing'
      ? { direction: req.query.direction }
      : {};
  const records = await ChainTransfer.find({
    userId: req.user._id,
    chain,
    network: res.locals.network,
    ...direction,
  })
    .sort({ createdAt: -1 })
    .limit(limit);
  res.json({
    success: true,
    data: records.map(record =>
      chain === 'stellar' ? publicStellarTransfer(record) : publicSolanaTransfer(record),
    ),
  });
});

router.get('/:chain/:network/transfers/:id', async (req, res) => {
  const chain = res.locals.chain as ChainId;
  if (!/^[a-f\d]{24}$/i.test(String(req.params.id)))
    return void res.status(400).json({ success: false, message: 'Invalid payment ID' });
  const record = await ChainTransfer.findOne({
    _id: req.params.id,
    userId: req.user._id,
    chain,
    network: res.locals.network,
  });
  if (!record)
    return void res.status(404).json({ success: false, message: 'Payment not found' });
  const reconciled =
    chain === 'stellar'
      ? await reconcileStellarTransfer(record)
      : await reconcileSolanaTransfer(record);
  res.json({
    success: true,
    data:
      chain === 'stellar'
        ? publicStellarTransfer(reconciled)
        : publicSolanaTransfer(reconciled),
  });
});

export default router;
