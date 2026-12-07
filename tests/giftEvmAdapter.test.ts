jest.mock("thirdweb", () => ({
  getContract: jest.fn((value: unknown) => value),
  getRpcClient: jest.fn(() => ({})),
}));
jest.mock("thirdweb/rpc", () => ({ eth_getBalance: jest.fn() }));
jest.mock("thirdweb/extensions/erc20", () => ({ balanceOf: jest.fn() }));
jest.mock("../src/services/token", () => ({ sendToken: jest.fn() }));
jest.mock("../src/services/walletProvisioning", () => ({
  deriveSmartWalletAddress: jest.fn(),
}));
jest.mock("../src/models/giftTransfer", () => ({
  GiftTransfer: {
    create: jest.fn(),
    findOne: jest.fn(),
    findById: jest.fn(),
    countDocuments: jest.fn(),
  },
}));
jest.mock("../src/config/mainnetPayments", () => {
  const actual = jest.requireActual("../src/config/mainnetPayments");
  return {
    ...actual,
    isUserFundedNetwork: jest.fn(() => true),
    paymentChain: jest.fn(() => ({ id: 8453 })),
  };
});
jest.mock("../src/config/tokens", () => {
  const actual = jest.requireActual("../src/config/tokens");
  return {
    ...actual,
    getTokenConfig: jest.fn((chain: string, symbol: string) => {
      if (symbol === "USDT" || symbol === "USDC")
        return { symbol, decimals: 6, address: "0xtoken" };
      if (symbol === "ETH") return { symbol, decimals: 18, address: "0x0" };
      return null;
    }),
  };
});

import { eth_getBalance } from "thirdweb/rpc";
import { balanceOf } from "thirdweb/extensions/erc20";
import { sendToken } from "../src/services/token";
import { deriveSmartWalletAddress } from "../src/services/walletProvisioning";
import { GiftTransfer } from "../src/models/giftTransfer";
import { evmAdapter } from "../src/services/giftChains/evm";

const sender = {
  _id: "640000000000000000000001",
  privateKey: `0x${"11".repeat(32)}`,
  walletAddress: "0xsenderwallet",
};

function giftRecord(overrides: Record<string, unknown> = {}) {
  return {
    _id: "6400000000000000000000ff",
    network: "base",
    tokenSymbol: "USDT",
    amount: "1.5",
    gasFloatUnits: "1000000000000000",
    senderAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    escrow: {
      address: "0xescrowsmartwallet",
      privateKey: `0x${"22".repeat(32)}`,
    },
    ...overrides,
  };
}

function ledgerRow(overrides: Record<string, unknown> = {}) {
  const row: any = {
    _id: "6400000000000000000000aa",
    status: "preparing",
    transactionHash: undefined,
    save: jest.fn(async function (this: any) {
      return this;
    }),
    ...overrides,
  };
  row.select = jest.fn(async () => row);
  return row;
}

beforeEach(() => {
  delete process.env.GIFT_EVM_GAS_FLOAT;
  (sendToken as jest.Mock).mockResolvedValue({ transactionHash: "0xreceipt" });
  (deriveSmartWalletAddress as jest.Mock).mockResolvedValue({
    address: "0xderived",
  });
  (GiftTransfer.create as jest.Mock).mockResolvedValue(ledgerRow());
  (GiftTransfer.findOne as jest.Mock).mockResolvedValue(null);
  (GiftTransfer.countDocuments as jest.Mock).mockResolvedValue(0);
  (eth_getBalance as jest.Mock).mockResolvedValue(1_000_000_000_000_000n);
  (balanceOf as jest.Mock).mockResolvedValue(1_000_000n);
});

describe("resolveAsset", () => {
  test("defaults to USDT with a 0.001 ETH float on base", async () => {
    const asset = await evmAdapter("base").resolveAsset();
    expect(asset.tokenSymbol).toBe("USDT");
    expect(asset.nativeSymbol).toBe("ETH");
    expect(asset.nativeDecimals).toBe(18);
    expect(asset.gasFloatUnits).toBe("1000000000000000");
    expect(asset.minAmountUnits).toBe(0n);
  });

  test("arc offers USDC only with a 6-decimal USDC float", async () => {
    const asset = await evmAdapter("arc").resolveAsset();
    expect(asset.tokenSymbol).toBe("USDC");
    expect(asset.nativeSymbol).toBe("USDC");
    expect(asset.nativeDecimals).toBe(6);
    expect(asset.gasFloatUnits).toBe("50000");
    await expect(evmAdapter("arc").resolveAsset("ETH")).rejects.toMatchObject({
      code: "GIFT_TOKEN_UNAVAILABLE",
      status: 400,
    });
    await expect(evmAdapter("base").resolveAsset("SOL")).rejects.toMatchObject({
      code: "GIFT_TOKEN_UNAVAILABLE",
    });
  });
});

describe("submitFunding", () => {
  test("creates one ledger row and folds the send result into it", async () => {
    const gift = giftRecord();
    const row = ledgerRow();
    (GiftTransfer.create as jest.Mock).mockResolvedValue(row);

    const result = await evmAdapter("base").submitFunding(sender, gift as any, "funding_amount");

    expect(GiftTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        giftId: gift._id,
        senderId: sender._id,
        kind: "funding_amount",
        tokenSymbol: "USDT",
        amount: "1.5",
        recipient: gift.escrow.address,
        idempotencyKey: `gift-fund-amount-${String(gift._id)}`,
        status: "preparing",
      }),
    );
    expect(sendToken).toHaveBeenCalledWith(
      gift.escrow.address,
      "1.5",
      "base",
      sender.privateKey,
      "USDT",
      sender.walletAddress,
    );
    expect(result.status).toBe("confirmed");
    expect(result.transactionHash).toBe("0xreceipt");
  });

  test("a duplicate idempotency key never re-sends", async () => {
    const gift = giftRecord();
    const existing = ledgerRow({ status: "failed" });
    const duplicate = Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    (GiftTransfer.create as jest.Mock).mockRejectedValue(duplicate);
    (GiftTransfer.findOne as jest.Mock).mockResolvedValue(existing);

    const result = await evmAdapter("base").submitFunding(sender, gift as any, "funding_gas");

    expect(result).toBe(existing);
    expect(sendToken).not.toHaveBeenCalled();
  });

  test("gas legs send the native float in native decimals", async () => {
    const gift = giftRecord();
    await evmAdapter("base").submitFunding(sender, gift as any, "funding_gas");
    expect(sendToken).toHaveBeenCalledWith(
      gift.escrow.address,
      "0.001",
      "base",
      sender.privateKey,
      "ETH",
      sender.walletAddress,
    );
    expect(GiftTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "funding_gas",
        tokenSymbol: "ETH",
        idempotencyKey: `gift-fund-gas-${String(gift._id)}`,
      }),
    );
  });
});

describe("submitPayout and submitRefund", () => {
  test("payout keys off the prior row count and sends from the escrow", async () => {
    const gift = giftRecord();
    (GiftTransfer.countDocuments as jest.Mock).mockResolvedValue(2);

    await evmAdapter("base").submitPayout(gift as any, "0xdestination");

    expect(GiftTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "payout",
        senderId: gift._id,
        recipient: "0xdestination",
        idempotencyKey: `gift-payout-${String(gift._id)}-3`,
      }),
    );
    expect(sendToken).toHaveBeenCalledWith(
      "0xdestination",
      "1.5",
      "base",
      gift.escrow.privateKey,
      "USDT",
      gift.escrow.address,
    );
  });

  test("refund legs use the gift token for the amount and native for gas", async () => {
    const gift = giftRecord();
    const adapter = evmAdapter("base");
    (GiftTransfer.countDocuments as jest.Mock)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);

    await adapter.submitRefund(gift as any, "refund_amount", "0");
    expect(GiftTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "refund_amount",
        tokenSymbol: "USDT",
        amount: "1.5",
        recipient: gift.senderAddress,
        idempotencyKey: `gift-refund_amount-${String(gift._id)}-1`,
      }),
    );

    await adapter.submitRefund(gift as any, "refund_gas", "0.001");
    expect(GiftTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "refund_gas",
        tokenSymbol: "ETH",
        amount: "0.001",
        idempotencyKey: `gift-refund_gas-${String(gift._id)}-2`,
      }),
    );
  });
});

describe("quoteSweep", () => {
  test("returns the native balance minus the gas float", async () => {
    const gift = giftRecord({ gasFloatUnits: "1000000000000000" });
    // balance 0.001 ETH minus float 0.001 ETH → nothing to sweep
    await expect(evmAdapter("base").quoteSweep(gift as any)).resolves.toBeNull();

    (eth_getBalance as jest.Mock).mockResolvedValue(3_000_000_000_000_000n);
    await expect(evmAdapter("base").quoteSweep(gift as any)).resolves.toBe("0.002");
  });

  test("arc sweeps its USDC pot through the token balance", async () => {
    const gift = giftRecord({ gasFloatUnits: "50000" });
    (balanceOf as jest.Mock).mockResolvedValue(150_000_000n);
    await expect(evmAdapter("arc").quoteSweep(gift as any)).resolves.toBe("149.95");
    (balanceOf as jest.Mock).mockResolvedValue(50_000n);
    await expect(evmAdapter("arc").quoteSweep(gift as any)).resolves.toBeNull();
  });
});

describe("awaitTransfer", () => {
  test("returns terminal outcomes without sleeping", async () => {
    const adapter = evmAdapter("base");
    (GiftTransfer.findById as jest.Mock).mockResolvedValue(null);
    await expect(adapter.awaitTransfer("id", 10)).resolves.toBe("missing");

    (GiftTransfer.findById as jest.Mock).mockResolvedValue(
      ledgerRow({ status: "confirmed" }),
    );
    await expect(adapter.awaitTransfer("id", 10)).resolves.toBe("confirmed");

    (GiftTransfer.findById as jest.Mock).mockResolvedValue(
      ledgerRow({ status: "failed" }),
    );
    await expect(adapter.awaitTransfer("id", 10)).resolves.toBe("failed");
  });

  test("a row stuck past the staleness window fails as review", async () => {
    const row = ledgerRow({ status: "pending" });
    row.createdAt = new Date(Date.now() - 120_000);
    (GiftTransfer.findById as jest.Mock).mockResolvedValue(row);

    await expect(evmAdapter("base").awaitTransfer("id", 10)).resolves.toBe("failed");
    expect(row.status).toBe("review");
    expect(row.failureCode).toBe("SUBMISSION_UNCERTAIN");
    expect(row.save).toHaveBeenCalled();
  });

  test("a fresh pending row returns pending once the deadline passes", async () => {
    const row = ledgerRow({ status: "pending" });
    row.createdAt = new Date();
    (GiftTransfer.findById as jest.Mock).mockResolvedValue(row);
    await expect(evmAdapter("base").awaitTransfer("id", 0)).resolves.toBe("pending");
  });
});

describe("claim address and retry classification", () => {
  test("validateClaimAddress checksums EVM addresses", () => {
    const adapter = evmAdapter("base");
    expect(adapter.validateClaimAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(
      "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa",
    );
    expect(() => adapter.validateClaimAddress("nope")).toThrow();
  });

  test("sendToken errors are never retried with a fresh key", () => {
    expect(evmAdapter("base").isRetryableSubmitError(new Error("anything"))).toBe(false);
    expect(evmAdapter("base").isRetryableSubmitError(undefined)).toBe(false);
  });
});
