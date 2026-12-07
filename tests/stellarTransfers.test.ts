jest.mock("../src/config/stellar", () => ({
  STELLAR_DECIMALS: 7,
  STELLAR_MEMO_MAX_BYTES: 280,
  STELLAR_QUOTE_TTL_MS: 60_000,
  getStellarConfig: jest.fn(),
}));
jest.mock("../src/services/stellarRpc", () => {
  class StellarRpcError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = "StellarRpcError";
    }
  }
  return { stellarFetch: jest.fn(), StellarRpcError };
});
jest.mock("../src/services/stellarWallet", () => ({
  getStellarAssetBalanceUnits: jest.fn(),
  getStellarBalanceUnits: jest.fn(),
  resolveStellarAccount: jest.fn(),
}));
jest.mock("../src/services/walletKey", () => ({
  withWalletKey: jest.fn(
    async (
      _userKey: string,
      _userId: string,
      fn: (key: { sign: (hash: Buffer) => Buffer }) => unknown,
    ) => fn({ sign: (hash: Buffer) => mockSign(hash) }),
  ),
}));
jest.mock("../src/models/chainTransfer", () => ({
  ChainTransfer: {
    findOne: jest.fn(),
    create: jest.fn(),
  },
}));
jest.mock("../src/config/chainAssets", () => {
  const actual = jest.requireActual("../src/config/chainAssets");
  return {
    ...actual,
    findChainAsset: jest.fn(),
  };
});

import { createHash } from "node:crypto";
import { Keypair, Operation, StrKey } from "@stellar/stellar-sdk";
import { getStellarConfig } from "../src/config/stellar";
import { findChainAsset } from "../src/config/chainAssets";
import { ChainTransfer } from "../src/models/chainTransfer";
import { stellarFetch, StellarRpcError } from "../src/services/stellarRpc";
import {
  getStellarBalanceUnits,
  resolveStellarAccount,
} from "../src/services/stellarWallet";
import { ChainPaymentError } from "../src/services/chainErrors";
import { submitStellarTransfer } from "../src/services/stellarTransfers";

const config = {
  enabled: true,
  transfersEnabled: true,
  name: "Stellar",
  horizon: "https://horizon.example",
  passphrase: "Public Global Stellar Network ; September 2015",
  explorer: "https://stellar.exp",
  feeUnits: 100n,
  reserveUnits: 10_000_000n,
  minSendUnits: 1n,
  maxSendUnits: 1_000_000_000_000n,
};

const sourceKeypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const sourceG = sourceKeypair.publicKey();
const freshG = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const existingG = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));

// Transaction.addSignature verifies the signature cryptographically, so the
// mocked wallet key must produce a real ed25519 signature over the tx hash.
let mockSign: (hash: Buffer) => Buffer = () => Buffer.alloc(64, 1);

const user = { _id: "640000000000000000000001", privateKey: `0x${"11".repeat(32)}` };
const idempotencyKey = "gift-fund-amount-6400000000000000000000ff";

function ledgerRecord(overrides: Record<string, unknown> = {}) {
  const record: any = {
    _id: "6400000000000000000000aa",
    status: "preparing",
    save: jest.fn(async function (this: any) {
      return this;
    }),
    ...overrides,
  };
  return record;
}

function mockChainAsset() {
  (findChainAsset as jest.Mock).mockReturnValue({
    symbol: "XLM",
    name: "Lumen",
    kind: "native",
    decimals: 7,
  });
}

/** Source account fetch → optional recipient probe → POST /transactions. */
function mockHorizon(recipientExists: boolean | "token") {
  const fetchMock = stellarFetch as jest.Mock;
  fetchMock.mockImplementation(async (_config: unknown, path: string, init?: any) => {
    if (init?.method === "POST")
      return { status: 200, data: { hash: "deadbeef", ledger: 42 } };
    if (path === `/accounts/${encodeURIComponent(sourceG)}`)
      return { status: 200, data: { sequence: "12345" } };
    if (path === `/accounts/${encodeURIComponent(freshG)}`) {
      if (recipientExists === true)
        return { status: 200, data: { account_id: freshG } };
      throw new StellarRpcError(404, "Not Found");
    }
    if (path === `/accounts/${encodeURIComponent(existingG)}`)
      return { status: 200, data: { account_id: existingG } };
    throw new StellarRpcError(404, `unexpected Horizon call: ${path}`);
  });
  return fetchMock;
}

beforeEach(() => {
  mockSign = (hash: Buffer) => sourceKeypair.sign(hash);
  (getStellarConfig as jest.Mock).mockReturnValue(config);
  mockChainAsset();
  (resolveStellarAccount as jest.Mock).mockResolvedValue({ address: sourceG });
  (getStellarBalanceUnits as jest.Mock).mockResolvedValue(100_000_000n);
  (ChainTransfer.findOne as jest.Mock).mockResolvedValue(null);
  (ChainTransfer.create as jest.Mock).mockImplementation(async (fields: any) =>
    ledgerRecord(fields),
  );
  jest.spyOn(Operation, "createAccount");
  jest.spyOn(Operation, "payment");
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("submitStellarTransfer native destination handling", () => {
  test("creates a fresh recipient account instead of paying into the void", async () => {
    mockHorizon(false);

    const record = await submitStellarTransfer(
      user,
      "mainnet",
      { recipientIdentifier: freshG, amount: "5" },
      idempotencyKey,
    );

    expect(Operation.createAccount).toHaveBeenCalledWith({
      destination: freshG,
      startingBalance: "5",
    });
    expect(Operation.payment).not.toHaveBeenCalled();
    expect(record.status).toBe("pending");
    expect(record.transactionHash).toBe("deadbeef");
    expect(record.save).toHaveBeenCalled();
  });

  test("pays normally when the recipient account already exists", async () => {
    mockHorizon(true);

    const record = await submitStellarTransfer(
      user,
      "mainnet",
      { recipientIdentifier: freshG, amount: "5" },
      idempotencyKey,
    );

    expect(Operation.createAccount).not.toHaveBeenCalled();
    expect(Operation.payment).toHaveBeenCalledWith(
      expect.objectContaining({ destination: freshG, amount: "5" }),
    );
    expect(record.status).toBe("pending");
    expect(record.transactionHash).toBe("deadbeef");
  });

  test("never probes the Horizon account for an existing recipient path", async () => {
    mockHorizon(true);

    await submitStellarTransfer(
      user,
      "mainnet",
      { recipientIdentifier: existingG, amount: "5" },
      idempotencyKey,
    );

    const paths = (stellarFetch as jest.Mock).mock.calls.map((call) => call[1]);
    expect(paths).toEqual([
      `/accounts/${encodeURIComponent(sourceG)}`,
      `/accounts/${encodeURIComponent(existingG)}`,
      "/transactions",
    ]);
    expect(Operation.payment).toHaveBeenCalled();
  });

  test("fails closed when a fresh recipient would get less than the reserve", async () => {
    mockHorizon(false);

    const record = await submitStellarTransfer(
      user,
      "mainnet",
      { recipientIdentifier: freshG, amount: "0.5" },
      idempotencyKey,
    );

    expect(Operation.createAccount).not.toHaveBeenCalled();
    expect(Operation.payment).not.toHaveBeenCalled();
    expect(record.status).toBe("failed");
    expect(record.failureCode).toBe("INVALID_PAYMENT");
    expect(record.signedHash).toBeUndefined();
  });

  test("an unexpected Horizon error fails the row without broadcasting", async () => {
    mockHorizon(true);
    (stellarFetch as jest.Mock).mockImplementation(async (_c: any, path: string, init?: any) => {
      if (init?.method === "POST") return { status: 200, data: { hash: "deadbeef" } };
      if (path === `/accounts/${encodeURIComponent(sourceG)}`)
        return { status: 200, data: { sequence: "12345" } };
      throw new StellarRpcError(500, "Horizon exploded");
    });

    const record = await submitStellarTransfer(
      user,
      "mainnet",
      { recipientIdentifier: existingG, amount: "5" },
      idempotencyKey,
    );

    expect(record.status).toBe("failed");
    expect(record.failureCode).toBe("CHAIN_UNAVAILABLE");
    expect(record.transactionHash).toBeUndefined();
  });
});

describe("submitStellarTransfer guards", () => {
  test("rejects a mismatched sender address before touching Horizon", async () => {
    await expect(
      submitStellarTransfer(
        user,
        "mainnet",
        {
          recipientIdentifier: existingG,
          amount: "5",
          senderAddress: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9)),
        },
        idempotencyKey,
      ),
    ).rejects.toMatchObject({ code: "SENDER_MISMATCH", status: 403 });
    expect(stellarFetch).not.toHaveBeenCalled();
  });

  test("rejects an unstable idempotency key", async () => {
    await expect(
      submitStellarTransfer(user, "mainnet", { recipientIdentifier: existingG, amount: "5" }, "short"),
    ).rejects.toMatchObject({ code: "INVALID_PAYMENT" });
    expect(stellarFetch).not.toHaveBeenCalled();
  });

  test("returns the existing row when the key already matches", async () => {
    const print = createHash("sha256")
      .update(JSON.stringify(["stellar", "mainnet", existingG, "XLM", "50000000", ""]))
      .digest("hex");
    const existing = ledgerRecord({ fingerprint: print });
    (ChainTransfer.findOne as jest.Mock).mockResolvedValue(existing);

    const record = await submitStellarTransfer(
      user,
      "mainnet",
      { recipientIdentifier: existingG, amount: "5" },
      idempotencyKey,
    );

    expect(record).toBe(existing);
    expect(ChainTransfer.create).not.toHaveBeenCalled();
    expect(stellarFetch).not.toHaveBeenCalled();
  });
});
