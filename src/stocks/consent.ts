import { createHash } from 'node:crypto';
import { Schema, model, models } from 'mongoose';
import { ChainPaymentError } from '../services/chainErrors';
import { STOCK_ATTESTATION, STOCK_DISCLOSURE } from './compliance';

/**
 * Server-side record of the disclosure acknowledgement.
 *
 * The old gate was a localStorage flag, which proved nothing: it could be set
 * by hand and did not survive a browser change. This stores a timestamped row
 * per user per disclosure version, together with the "not a US person and not
 * resident in a restricted jurisdiction" attestation, so an order can require
 * evidence instead of a client hint.
 */
const schema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    disclosureVersion: { type: String, required: true },
    notRestrictedPerson: { type: Boolean, required: true },
    acceptedAt: { type: Date, required: true },
    /** Salted digest; the raw edge IP is never persisted. */
    ipHash: String,
    country: String,
    userAgent: String,
  },
  { timestamps: true },
);
schema.index({ userId: 1, disclosureVersion: 1 }, { unique: true });

export const StockConsent = models.StockConsent || model('StockConsent', schema);

export interface StockConsentState {
  accepted: boolean;
  disclosureVersion: string;
  acceptedAt?: string;
  notRestrictedPerson: boolean;
  attestation: string;
}

export function hashStockIp(ip?: string): string | undefined {
  if (!ip) return undefined;
  const secret = process.env.RATE_LIMIT_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error('RATE_LIMIT_SECRET (or JWT_SECRET) is required to hash stock IPs');
  return createHash('sha256').update(`${secret}:${ip}`).digest('hex');
}

export async function stockConsentState(
  userId: unknown,
  version: string = STOCK_DISCLOSURE.version,
): Promise<StockConsentState> {
  const row = await StockConsent.findOne({ userId, disclosureVersion: version })
    .lean<any>()
    .catch(() => null);
  return {
    accepted: !!row && row.notRestrictedPerson === true,
    disclosureVersion: version,
    acceptedAt: row?.acceptedAt ? new Date(row.acceptedAt).toISOString() : undefined,
    notRestrictedPerson: row?.notRestrictedPerson === true,
    attestation: STOCK_ATTESTATION,
  };
}

export async function requireStockConsent(userId: unknown): Promise<StockConsentState> {
  const state = await stockConsentState(userId);
  if (!state.accepted)
    throw new ChainPaymentError(
      'CONSENT_REQUIRED',
      'Read and accept the tokenized-stock disclosure before your first order.',
      409,
    );
  return state;
}

export interface StockConsentInput {
  disclosureVersion?: string;
  /** Explicit positive confirmation; anything else is refused. */
  notRestrictedPerson?: boolean;
}

export async function recordStockConsent(
  userId: unknown,
  input: StockConsentInput,
  context: { ip?: string; country?: string; userAgent?: string } = {},
): Promise<StockConsentState> {
  if (input?.notRestrictedPerson !== true)
    throw new ChainPaymentError('ATTESTATION_REQUIRED', STOCK_ATTESTATION, 400);

  const version = String(input.disclosureVersion || STOCK_DISCLOSURE.version);
  if (version !== STOCK_DISCLOSURE.version)
    throw new ChainPaymentError(
      'DISCLOSURE_OUTDATED',
      'The disclosure changed. Read the current version and accept it again.',
      409,
    );

  const acceptedAt = new Date();
  await StockConsent.findOneAndUpdate(
    { userId, disclosureVersion: version },
    {
      $set: {
        notRestrictedPerson: true,
        acceptedAt,
        ipHash: hashStockIp(context.ip),
        country: context.country || undefined,
        userAgent: (context.userAgent || '').slice(0, 200) || undefined,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  return {
    accepted: true,
    disclosureVersion: version,
    acceptedAt: acceptedAt.toISOString(),
    notRestrictedPerson: true,
    attestation: STOCK_ATTESTATION,
  };
}
