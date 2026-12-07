import mongoose, { Schema, type Connection } from "mongoose";

const schemas = {
  Notice: new Schema({
    _id: String,
    userId: String,
    kind: String,
    phone: { type: String, select: false },
    status: { type: String, default: "queued" },
    attempts: { type: Number, default: 0 },
    createdAt: Date,
    nextAttemptAt: Date,
    leaseUntil: Date,
    messageId: String,
  }),
  Event: new Schema(
    {
      _id: String,
      version: Number,
      occurredAt: { type: Date, index: true },
      source: String,
      actorId: String,
      action: { type: String, index: true },
      outcome: String,
      severity: String,
      requestId: String,
      sessionRef: String,
      route: String,
      method: String,
      status: Number,
      chainId: Number,
      wallet: String,
      transactionHash: String,
      intentId: String,
      environment: String,
      deployment: String,
      detail: String,
      ipHash: String,
    },
    { strict: "throw" },
  ),
  RequestContext: new Schema({
    _id: String,
    ip: String,
    userAgent: String,
    expiresAt: Date,
  }),
  Incident: new Schema({
    _id: String,
    eventId: String,
    severity: String,
    title: String,
    status: { type: String, default: "open", index: true },
    createdAt: Date,
    updatedAt: Date,
    acknowledgedBy: String,
    resolution: String,
    attempts: { type: Number, default: 0 },
    delivery: { type: String, default: "queued" },
    nextAttemptAt: Date,
    leaseUntil: Date,
  }),
  Admin: new Schema({
    _id: String,
    role: { type: String, enum: ["viewer", "responder", "administrator"] },
    disabled: Boolean,
    bootstrapHash: String,
    bootstrapExpiresAt: Date,
  }),
  AdminSession: new Schema({
    _id: String,
    adminId: String,
    createdAt: Date,
    expiresAt: Date,
    revokedAt: Date,
  }),
  Credential: new Schema({
    _id: String,
    principalId: { type: String, index: true },
    scope: String,
    publicKey: Buffer,
    counter: Number,
    transports: [String],
    createdAt: Date,
    backedUp: Boolean,
    deviceType: { type: String, enum: ["singleDevice", "multiDevice"] },
  }),
  Challenge: new Schema({
    _id: String,
    principalId: String,
    scope: String,
    purpose: String,
    challenge: String,
    transactionDigest: String,
    transactionKind: String,
    transactionRecipient: String,
    expiresAt: Date,
    sessionRef: String,
    intentId: String,
  }),
  Checkpoint: new Schema({
    _id: String,
    chainId: Number,
    blockNumber: Number,
    blockHash: String,
    updatedAt: Date,
    status: String,
    errorCode: String,
    coverage: String,
  }),
};
schemas.AdminSession.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schemas.Challenge.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schemas.RequestContext.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schemas.Event.index({ occurredAt: -1, _id: -1 });
let connection: Connection | undefined;

function primaryMongoUrl(): string | undefined {
  return process.env.DEV_MONGO_URL || process.env.PROD_MONGO_URL || process.env.MONGODB_URI;
}

function securityStoreUrl(): string {
  const primary = process.env.SECURITY_STORE_URL;
  if (primary) return primary;
  if (process.env.NODE_ENV === 'production')
    throw new Error("Independent security storage is not configured");
  // In development the security store must share the primary database so
  // passkeys are keyed by the same user _id as the accounts table. Falling
  // back to an isolated local database here split the two stores and made
  // enrolled passkeys invisible (false "Secure your account" prompt).
  const primaryDatabase = primaryMongoUrl();
  if (!primaryDatabase)
    throw new Error("Independent security storage is not configured");
  return primaryDatabase;
}

async function openSecurityConnection(uri: string): Promise<Connection> {
  const connection = mongoose.createConnection(uri, {
    autoIndex: false,
    serverSelectionTimeoutMS: 3000,
    maxPoolSize: 5,
  });
  await connection.asPromise();
  return connection;
}

export async function securityStore() {
  if (!connection) {
    const primary = process.env.SECURITY_STORE_URL;
    try {
      connection = await openSecurityConnection(securityStoreUrl());
    } catch (error) {
      // Outside production a broken SECURITY_STORE_URL (a stale Atlas cluster,
      // for instance) falls back to the local database once, instead of failing
      // every audited write. Production never falls back: the independent store
      // is a control, not an optional convenience.
      const fallback =
        process.env.NODE_ENV === 'production'
          ? undefined
          : process.env.DEV_MONGO_FALLBACK_URL || primaryMongoUrl();
      if (!primary || !fallback || fallback === primary) throw error;
      console.warn(
        '[securityStore] primary store is unreachable; using the development fallback',
        { reason: error instanceof Error ? error.name : 'Error' },
      );
      connection = await openSecurityConnection(fallback);
    }
  }
  try {
    await connection.asPromise();
  } catch (error) {
    // A failed initial server selection rejects asPromise for the lifetime of
    // the cached connection, which would fail every audited write until restart.
    // Drop it so the next request rebuilds a fresh connection and the retry the
    // error message promises can actually succeed.
    const failed = connection;
    connection = undefined;
    void failed.close().catch(() => undefined);
    throw error;
  }
  return Object.fromEntries(
    Object.entries(schemas).map(([name, schema]) => [
      name,
      connection!.models[`Security${name}`] ||
        connection!.model(`Security${name}`, schema),
    ]),
  ) as Record<keyof typeof schemas, mongoose.Model<any>>;
}
export async function closeSecurityStore() {
  await connection?.close();
  connection = undefined;
}
