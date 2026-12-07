jest.mock("../src/models/gift", () => ({
  Gift: {
    create: jest.fn(),
    find: jest.fn(),
    findById: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(),
  },
}));
jest.mock("../src/models/botTransfer", () => ({
  BotTransfer: {
    create: jest.fn(),
    find: jest.fn(),
    findById: jest.fn(),
    findOne: jest.fn(),
    countDocuments: jest.fn(),
  },
}));
jest.mock("../src/models/models", () => ({
  User: { findOne: jest.fn(), findById: jest.fn() },
}));
jest.mock("../src/config/botchain", () => ({
  getBotConfig: jest.fn(),
  isBotNetwork: jest.fn(() => true),
  botCapabilities: jest.fn(() => []),
}));
jest.mock("../src/services/botchainWallet", () => ({
  resolveBotAccount: jest.fn(),
  prepareBotTransfer: jest.fn(),
  quoteMaxBotTransfer: jest.fn(),
}));
jest.mock("../src/services/botchainTransfers", () => ({
  normalizeBotRecipientPhone: jest.fn((value: string) => value),
  submitBotTransfer: jest.fn(),
  transferFingerprint: jest.fn(() => "fingerprint"),
  reconcileBotTransfer: jest.fn(async (record: { status: string }) => {
    record.status = "confirmed";
    return record;
  }),
}));

import { Gift } from "../src/models/gift";
import { BotTransfer } from "../src/models/botTransfer";
import { User } from "../src/models/models";
import { getBotConfig } from "../src/config/botchain";
import {
  resolveBotAccount,
  prepareBotTransfer,
  quoteMaxBotTransfer,
} from "../src/services/botchainWallet";
import { BotPaymentError } from "../src/services/botchainErrors";
import {
  GiftError,
  claimGift,
  createGift,
  driveRefund,
  generateGiftCode,
  giftPipeline,
  lookupGift,
  normalizeGiftCode,
  runGiftWorkerCycle,
} from "../src/services/giftService";
import { submitGiftFundingTransfer } from "../src/services/giftBotEngine";
import { submitBotTransfer } from "../src/services/botchainTransfers";

// Jest does not load .env; code hashing needs a secret at call time.
process.env.JWT_SECRET = process.env.JWT_SECRET || "gift-test-secret";

/** Gift.find in the worker chains .limit(); resolve the same array either way. */
function giftFindResults(byQuery: (query: any) => any[]) {
  (Gift.find as jest.Mock).mockImplementation((query: any) => ({
    limit: jest.fn().mockResolvedValue(byQuery(query)),
  }));
}

const botConfig = {
  key: "botchain",
  id: 677,
  name: "BOT Chain",
  enabled: true,
  transfersEnabled: true,
  depositIndexingEnabled: false,
  rpc: "https://rpc.example",
  bundler: "https://bundler.example",
  entryPoint: "0xentry",
  explorer: "https://scan.example",
  tokens: { USDT: { symbol: "USDT", decimals: 6, address: "0xusdt" } },
};

const sender = {
  _id: "640000000000000000000001",
  privateKey: `0x${"11".repeat(32)}`,
  walletAddress: "0xSenderLegacy",
};

function mockGiftRecord(overrides: Record<string, unknown> = {}) {
  const gift: any = {
    _id: "6400000000000000000000ff",
    status: "pending",
    network: "botchain",
    tokenSymbol: "USDT",
    amount: "1.5",
    amountUnits: "1500000",
    gasFloatUnits: "20000000000000000",
    senderAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    recipientHint: "+2547***97",
    escrow: { address: "0xescrow", privateKey: `0x${"22".repeat(32)}` },
    save: jest.fn(async function (this: any) {
      return this;
    }),
    ...overrides,
  };
  return gift;
}

function mockTransferRecord(overrides: Record<string, unknown> = {}) {
  const record: any = {
    _id: "6400000000000000000000aa",
    status: "preparing",
    userOpHash: undefined,
    transactionHash: "0xtxhash",
    save: jest.fn(async function (this: any) {
      return this;
    }),
    ...overrides,
  };
  // awaitGiftTransfer awaits the doc directly; txHashOf chains .select().
  record.select = jest.fn(async () => record);
  return record;
}

beforeEach(() => {
  jest.clearAllMocks();
  (getBotConfig as jest.Mock).mockReturnValue(botConfig);
  (resolveBotAccount as jest.Mock).mockResolvedValue({
    address: "0xSenderAccount",
  });
  giftPipeline.drive = jest.fn().mockResolvedValue(undefined);
});

describe("gift codes", () => {
  test("issues grouped codes from an unambiguous alphabet", () => {
    const code = generateGiftCode();
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(code).not.toMatch(/[OI01]/);
  });

  test("normalizes separators and case, rejects malformed input", () => {
    const code = generateGiftCode();
    expect(normalizeGiftCode(code.toLowerCase())).toBe(code);
    expect(normalizeGiftCode(code.replace(/-/g, ""))).toBe(code);
    expect(normalizeGiftCode("too-short")).toBe("");
    expect(normalizeGiftCode(undefined)).toBe("");
  });
});

describe("createGift", () => {
  test("rejects recipients who already have a NexusPay account", async () => {
    (User.findOne as jest.Mock).mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: "user-1" }),
    });
    await expect(
      createGift(sender as any, {
        recipientIdentifier: "+254711100097",
        amount: "5",
        network: "botchain",
      }),
    ).rejects.toMatchObject({ code: "RECIPIENT_IN_NETWORK", status: 409 });
    expect(Gift.create).not.toHaveBeenCalled();
  });

  test("rejects malformed identifiers and non-positive amounts", async () => {
    await expect(
      createGift(sender as any, {
        recipientIdentifier: "not-a-contact",
        amount: "5",
        network: "botchain",
      }),
    ).rejects.toMatchObject({ code: "INVALID_RECIPIENT" });
    await expect(
      createGift(sender as any, {
        recipientIdentifier: "friend@example.com",
        amount: "0",
        network: "botchain",
      }),
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
  });

  test("stores only a hash of the code and returns it exactly once", async () => {
    (User.findOne as jest.Mock).mockReturnValue({
      select: jest.fn().mockResolvedValue(null),
    });
    const created = mockGiftRecord({ status: "funding_amount" });
    (Gift.create as jest.Mock).mockImplementation(async (doc: any) => ({
      ...created,
      ...doc,
      save: created.save,
    }));
    (resolveBotAccount as jest.Mock).mockResolvedValue({
      address: "0xSenderAccount",
    });

    const { code, gift } = await createGift(sender as any, {
      recipientIdentifier: "friend@example.com",
      amount: "5",
      network: "botchain",
    });

    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-/);
    const stored: any = (Gift.create as jest.Mock).mock.calls[0][0];
    expect(stored.codeHash).not.toContain(code.replace(/-/g, ""));
    expect(stored.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.senderAddress).toBe("0xsenderaccount");
    expect(stored.status).toBe("funding_amount");
    expect(giftPipeline.drive).toHaveBeenCalledWith(String(gift._id));
    // Escrow account persisted under the gift id so later legs can resolve it.
    expect(resolveBotAccount).toHaveBeenCalledWith(
      expect.objectContaining({ _id: gift._id }),
      "botchain",
      "gift",
    );
  });

  test("rejects when the sender key is unreadable", async () => {
    await expect(
      createGift({ _id: "u1", walletAddress: "0xw" } as any, {
        recipientIdentifier: "friend@example.com",
        amount: "5",
        network: "botchain",
      }),
    ).rejects.toMatchObject({ code: "WALLET_KEY_UNAVAILABLE", status: 503 });
  });
});

describe("claimGift", () => {
  test("maps an already-claimed gift to 410", async () => {
    (Gift.findOneAndUpdate as jest.Mock).mockResolvedValue(null);
    (Gift.findOne as jest.Mock).mockResolvedValue(
      mockGiftRecord({ status: "claimed" }),
    );
    await expect(
      claimGift("ABCD-EFGH-JKMN", {
      address: "0x1111111111111111111111111111111111111111",
    }),
    ).rejects.toMatchObject({ code: "GIFT_ALREADY_CLAIMED", status: 410 });
  });

  test("claims a pending gift to the destination and marks it claimed", async () => {
    const gift = mockGiftRecord({ status: "claiming" });
    (Gift.findOneAndUpdate as jest.Mock).mockImplementation(
      async (_filter: any, update: any) => {
        Object.assign(gift, update.$set);
        return gift;
      },
    );
    const record = mockTransferRecord({ status: "preparing" });
    (BotTransfer.findOne as jest.Mock).mockImplementation(() => ({
      sort: jest.fn().mockResolvedValue(null),
    }));
    (BotTransfer.countDocuments as jest.Mock).mockResolvedValue(0);
    (BotTransfer.create as jest.Mock).mockResolvedValue(record);
    (BotTransfer.findById as jest.Mock).mockImplementation(() => record);
    (prepareBotTransfer as jest.Mock).mockResolvedValue({
      userOpHash: "0xuserop",
      submit: jest.fn().mockResolvedValue("0xuserop"),
    });

    const view = await claimGift("ABCD-EFGH-JKMN", {
      address: "0x1111111111111111111111111111111111111111",
      userId: "640000000000000000000002",
    });

    expect(view.status).toBe("claimed");
    expect(view.claimDestination).toBe(
      "0x1111111111111111111111111111111111111111",
    );
    expect(record.userOpHash).toBe("0xuserop");
    expect(gift.save).toHaveBeenCalled();
  });

  test("releases the claim lock when the payout fails before submission", async () => {
    const gift = mockGiftRecord({ status: "claiming" });
    (Gift.findOneAndUpdate as jest.Mock).mockResolvedValue(gift);
    (BotTransfer.findOne as jest.Mock).mockImplementation(() => ({
      sort: jest.fn().mockResolvedValue(null),
    }));
    (BotTransfer.countDocuments as jest.Mock).mockResolvedValue(0);
    (BotTransfer.create as jest.Mock).mockRejectedValue(
      new Error("network exploded"),
    );
    (Gift.updateOne as jest.Mock).mockResolvedValue({});

    await expect(
      claimGift("ABCD-EFGH-JKMN", {
        address: "0x1111111111111111111111111111111111111111",
      }),
    ).rejects.toThrow("network exploded");
    expect(Gift.updateOne).toHaveBeenCalledWith(
      { _id: gift._id, status: "claiming" },
      expect.objectContaining({
        $set: expect.objectContaining({ status: "pending" }),
      }),
    );
  });

  test("rejects an invalid destination address", async () => {
    await expect(
      claimGift("ABCD-EFGH-JKMN", { address: "not-an-address" }),
    ).rejects.toMatchObject({ code: "INVALID_DESTINATION" });
    expect(Gift.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("lookupGift", () => {
  test("returns the public view without the code hash or escrow key", async () => {
    const gift = mockGiftRecord({ status: "pending" });
    (Gift.findOne as jest.Mock).mockResolvedValue(gift);
    (Gift.findById as jest.Mock).mockResolvedValue(gift);
    (BotTransfer.findById as jest.Mock).mockResolvedValue(null);

    const view = await lookupGift("ABCD-EFGH-JKMN");
    expect(view).toMatchObject({
      status: "pending",
      amount: "1.5",
      tokenSymbol: "USDT",
      network: "botchain",
    });
    expect(JSON.stringify(view)).not.toContain("codeHash");
    expect(JSON.stringify(view)).not.toContain("privateKey");
  });

  test("rejects unknown codes as 404", async () => {
    (Gift.findOne as jest.Mock).mockResolvedValue(null);
    await expect(lookupGift("ABCD-EFGH-JKMN")).rejects.toMatchObject({
      code: "GIFT_NOT_FOUND",
      status: 404,
    });
  });
});

describe("runGiftWorkerCycle", () => {
  test("moves an expired pending gift through refund to refunded", async () => {
    const gift = mockGiftRecord({
      status: "pending",
      expiresAt: new Date(Date.now() - 1000),
    });
    giftFindResults((query) => (query?.status === "pending" ? [gift] : []));
    (Gift.findOneAndUpdate as jest.Mock).mockImplementation(
      async (_filter: any, update: any) => {
        Object.assign(gift, update.$set);
        return gift;
      },
    );
    (Gift.findById as jest.Mock).mockResolvedValue(gift);
    const record = mockTransferRecord({ status: "preparing" });
    (BotTransfer.findOne as jest.Mock).mockImplementation(() => ({
      sort: jest.fn().mockResolvedValue(null),
    }));
    (BotTransfer.countDocuments as jest.Mock).mockResolvedValue(0);
    (BotTransfer.create as jest.Mock).mockResolvedValue(record);
    (BotTransfer.findById as jest.Mock).mockImplementation(() => record);
    (prepareBotTransfer as jest.Mock).mockResolvedValue({
      userOpHash: "0xrefundop",
      submit: jest.fn().mockResolvedValue("0xrefundop"),
    });
    (quoteMaxBotTransfer as jest.Mock).mockRejectedValue(
      new BotPaymentError("INSUFFICIENT_GAS", "nothing to sweep"),
    );

    await runGiftWorkerCycle();

    expect(gift.status).toBe("refunded");
    expect(record.userOpHash).toBe("0xrefundop");
    expect(BotTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "USDT",
        recipient: "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa",
        direction: "outgoing",
      }),
    );
  });

  test("is a no-op when no gifts need attention", async () => {
    giftFindResults(() => []);
    await expect(runGiftWorkerCycle()).resolves.toBeUndefined();
    expect(BotTransfer.create).not.toHaveBeenCalled();
  });
});

describe("funding conflict handling", () => {
  test("gift network unavailable is a typed 503", async () => {
    (getBotConfig as jest.Mock).mockReturnValue({
      ...botConfig,
      transfersEnabled: false,
    });
    await expect(
      createGift(sender as any, {
        recipientIdentifier: "friend@example.com",
        amount: "5",
        network: "botchain",
      }),
    ).rejects.toMatchObject({ code: "GIFT_NETWORK_UNAVAILABLE", status: 503 });
  });

  test("GiftError instances keep their client-facing code", () => {
    const error = new GiftError("RECIPIENT_IN_NETWORK", "nope", 409);
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(409);
  });
});

describe("funding legs", () => {
  test("funds the resolved escrow account, not the raw escrow key address", async () => {
    (resolveBotAccount as jest.Mock).mockResolvedValue({
      address: "0xResolvedEscrowAccount",
    });
    (submitBotTransfer as jest.Mock).mockResolvedValue({
      _id: "6400000000000000000000b1",
      status: "preparing",
    });
    const gift = mockGiftRecord();
    await submitGiftFundingTransfer(sender as any, gift as any, "amount");
    expect(resolveBotAccount).toHaveBeenCalledWith(
      { _id: gift._id, privateKey: gift.escrow.privateKey },
      "botchain",
      "gift",
    );
    expect(submitBotTransfer).toHaveBeenCalledWith(
      sender as any,
      "botchain",
      expect.objectContaining({
        recipientIdentifier: "0xResolvedEscrowAccount",
        tokenSymbol: "USDT",
        amount: "1.5",
        senderAddress: gift.senderAddress,
      }),
      `gift-fund-amount-${String(gift._id)}`,
    );
  });
});

describe("refund retry after a failed leg", () => {
  test("drops the dead pointer so the next cycle resubmits with a fresh attempt", async () => {
    const gid = "6400000000000000000000ff";
    const failedLegId = "6400000000000000000000f1";
    const gift = mockGiftRecord({
      status: "refunding",
      refundUsdtTransferId: failedLegId,
    });
    (Gift.findById as jest.Mock).mockResolvedValue(gift);
    (BotTransfer.findById as jest.Mock).mockResolvedValue({
      _id: failedLegId,
      status: "failed",
    });

    await driveRefund(gift as any);
    expect(gift.refundUsdtTransferId).toBeUndefined();
    expect(gift.save).toHaveBeenCalled();

    (BotTransfer.findOne as jest.Mock).mockReturnValue({
      sort: jest.fn().mockResolvedValue(null),
    });
    (BotTransfer.countDocuments as jest.Mock).mockResolvedValue(1);
    (BotTransfer.create as jest.Mock).mockResolvedValue(
      mockTransferRecord({ status: "preparing" }),
    );
    (prepareBotTransfer as jest.Mock).mockResolvedValue({
      userOpHash: "0xopretry2",
      submit: jest.fn(async () => "0xopretry2"),
    });

    await driveRefund(gift as any);
    expect(BotTransfer.create).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `gift-refund-usdt-${gid}-2`,
        sender: "0xsenderaccount",
        status: "preparing",
      }),
    );
  });
});
