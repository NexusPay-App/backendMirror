import mongoose from 'mongoose';
import config from '../config/env';

/**
 * Development fallback for a stale remote URL.
 *
 * `DEV_MONGO_URL` in a long-lived `.env` is often a shared Atlas cluster that is
 * periodically unreachable from a laptop. Falling back implicitly was unsafe: a
 * short outage made the server quietly run against an empty database, so the
 * next Google sign-in created a fresh account with a fresh wallet instead of
 * finding the funded one. The fallback is therefore opt-in only — set
 * `DEV_MONGO_FALLBACK_URL` when you deliberately want an isolated local
 * database — and every connection logs the database it actually reached.
 */
function devFallbackUrl(): string | undefined {
  if (process.env.NODE_ENV === 'production') return undefined;
  return process.env.DEV_MONGO_FALLBACK_URL?.trim() || undefined;
}

function describe(uri: string): string {
  try {
    const parsed = new URL(uri);
    const database = parsed.pathname.replace(/^\//, '');
    return database ? `${parsed.host}/${database}` : parsed.host;
  } catch {
    return 'configured database';
  }
}

function describeConnection(): string {
  const { host, name } = mongoose.connection;
  return name ? `${host}/${name}` : host;
}

export async function connect() {
  if (!config.MONGO_URL) throw new Error('MongoDB URL is not configured');
  const primary = config.MONGO_URL;
  try {
    await mongoose.connect(primary, { autoIndex: false, serverSelectionTimeoutMS: 10000 });
  } catch (error) {
    const fallback = devFallbackUrl();
    if (!fallback || fallback === primary) {
      console.error('[database] primary MongoDB is unreachable; refusing to start', {
        primary: describe(primary),
        reason: error instanceof Error ? error.name : 'Error',
      });
      throw error;
    }
    console.warn('[database] primary MongoDB is unreachable; using the explicitly configured fallback', {
      primary: describe(primary),
      fallback: describe(fallback),
      reason: error instanceof Error ? error.name : 'Error',
    });
    await mongoose.disconnect().catch(() => undefined);
    await mongoose.connect(fallback, { autoIndex: false, serverSelectionTimeoutMS: 10000 });
  }
  console.info('[database] connected', { database: describeConnection() });
}
