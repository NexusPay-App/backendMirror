jest.mock("../src/services/walletProvisioning", () => ({
  createVerifiedSmartWallet: jest.fn(),
}));
jest.mock("../src/models/models", () => ({
  User: { findById: jest.fn() },
}));
jest.mock("../src/models/verifiedSession", () => ({
  VerifiedSession: { create: jest.fn(), updateOne: jest.fn() },
}));
jest.mock("../src/services/securityAlerts", () => ({
  queueSecurityNotice: jest.fn(),
}));

import { ensureWalletForAuth } from "../src/services/sessions";
import { createVerifiedSmartWallet } from "../src/services/walletProvisioning";
import { User } from "../src/models/models";

const FRESH = {
  privateKey: "0xfreshkey",
  walletAddress: "0xFreshAddress0000000000000000000000000001",
  personalEoa: "0xPersonalEoa0000000000000000000000000001",
};
const OLD = "0xOldAddress00000000000000000000000000001";

function makeDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: "user-1",
    walletAddress: OLD,
    walletRecreateRequired: false,
    walletStatus: "ready",
    privateKey: "0xstoredkey",
    walletAddressHistory: undefined,
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

function mockFind(...docs: any[]) {
  let i = 0;
  (User.findById as jest.Mock).mockImplementation(() => {
    const doc = docs[Math.min(i++, docs.length - 1)];
    return { select: jest.fn().mockResolvedValue(doc) };
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  (createVerifiedSmartWallet as jest.Mock).mockResolvedValue(FRESH);
});

test("healthy wallet is left alone (key check only)", async () => {
  const doc = makeDoc();
  mockFind(doc);
  const user = { _id: "user-1", walletAddress: OLD, walletRecreateRequired: false } as any;

  await ensureWalletForAuth(user);

  expect(User.findById).toHaveBeenCalledWith("user-1");
  expect(createVerifiedSmartWallet).not.toHaveBeenCalled();
  expect(doc.save).not.toHaveBeenCalled();
  expect(user.walletAddress).toBe(OLD);
});

test("missing wallet is provisioned", async () => {
  const doc = makeDoc({ walletAddress: undefined, walletRecreateRequired: false, privateKey: undefined });
  mockFind(doc);
  const user = { _id: "user-1" } as any;

  await ensureWalletForAuth(user);

  expect(createVerifiedSmartWallet).toHaveBeenCalledWith("arbitrum");
  expect(doc.privateKey).toBe(FRESH.privateKey);
  expect(doc.walletAddress).toBe(FRESH.walletAddress);
  expect(doc.walletStatus).toBe("ready");
  expect(doc.walletRecreateRequired).toBe(false);
  expect(doc.save).toHaveBeenCalledTimes(1);
  expect(user.walletAddress).toBe(FRESH.walletAddress);
});

test("existing wallet is preserved even when recreate flag is set", async () => {
  const doc = makeDoc({ walletRecreateRequired: true });
  mockFind(doc);
  const user = { _id: "user-1", walletAddress: OLD, walletRecreateRequired: true } as any;

  await ensureWalletForAuth(user);

  expect(createVerifiedSmartWallet).not.toHaveBeenCalled();
  expect(doc.save).not.toHaveBeenCalled();
  expect(user.walletAddress).toBe(OLD);
});

test("existing wallet is preserved even when key is unreadable", async () => {
  const doc = makeDoc({ walletRecreateRequired: false });
  Object.defineProperty(doc, "privateKey", {
    configurable: true,
    get() {
      throw new Error("decrypt failed");
    },
    set() {},
  });
  mockFind(doc);
  const user = { _id: "user-1", walletAddress: OLD, walletRecreateRequired: false } as any;

  await ensureWalletForAuth(user);

  expect(createVerifiedSmartWallet).not.toHaveBeenCalled();
  expect(doc.save).not.toHaveBeenCalled();
  expect(user.walletAddress).toBe(OLD);
});

test("provisioning failures never block authentication", async () => {
  (createVerifiedSmartWallet as jest.Mock).mockRejectedValue(new Error("rpc down"));
  const user = { _id: "user-1", walletRecreateRequired: true } as any;
  // user has no walletAddress, so provisioning attempted and fails gracefully
  await expect(ensureWalletForAuth(user)).resolves.toBeUndefined();
});

test("key-check read failures fail open", async () => {
  (User.findById as jest.Mock).mockReturnValue({ select: jest.fn().mockRejectedValue(new Error("db down")) });
  const user = { _id: "user-1", walletAddress: OLD } as any;
  await expect(ensureWalletForAuth(user)).resolves.toBeUndefined();
  expect(createVerifiedSmartWallet).not.toHaveBeenCalled();
});
