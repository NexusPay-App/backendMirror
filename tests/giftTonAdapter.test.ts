jest.mock("../src/config/ton", () => ({
  TON_DECIMALS: 9,
  TON_GAS_RESERVE: 10_000_000n,
  getTonConfig: jest.fn(),
}));
jest.mock("../src/models/tonTransfer", () => ({
  TonTransfer: {
    findById: jest.fn(),
    countDocuments: jest.fn(),
  },
}));
jest.mock("../src/services/tonTransfers", () => ({
  submitTonTransfer: jest.fn(),
  reconcileTonTransfer: jest.fn(),
}));
jest.mock("../src/services/tonWallet", () => ({
  deriveTonAccount: jest.fn(),
  getTonBalanceUnits: jest.fn(),
  resolveTonAccount: jest.fn(),
}));

import { getTonConfig } from "../src/config/ton";
import { TonTransfer } from "../src/models/tonTransfer";
import {
  reconcileTonTransfer,
  submitTonTransfer,
} from "../src/services/tonTransfers";
import {
  deriveTonAccount,
  getTonBalanceUnits,
  resolveTonAccount,
} from "../src/services/tonWallet";
import { TonPaymentError } from "../src/services/tonErrors";
import { tonAdapter } from "../src/services/giftChains/ton";

const mainnetConfig = {
  enabled: true,
  transfersEnabled: true,
  name: "TON",
  maxSendUnits: 100_000_000_000n,
};

const gift = {
  _id: "6400000000000000000000ff",
  network: "ton",
  tokenSymbol: "TON",
  amount: "1.5",
  gasFloatUnits: "50000000",
  senderAddress: "0:" + "aa".repeat(32),
  escrow: {
    address: "0:" + "bb".repeat(32),
    privateKey: `0x${"22".repeat(32)}`,
  },
};

function transferRecord(overrides: Record<string, unknown> = {}) {
  const record: any = {
    _id: "6400000000000000000000aa",
    status: "submitted",
    transactionHash: "tonhash",
    save: jest.fn(async function (this: any) {
      return this;
    }),
    ...overrides,
  };
  record.select = jest.fn(async () => record);
  return record;
}

beforeEach(() => {
  delete process.env.GIFT_TON_GAS_FLOAT;
  (getTonConfig as jest.Mock).mockReturnValue(mainnetConfig);
  (submitTonTransfer as jest.Mock).mockResolvedValue(transferRecord());
  (reconcileTonTransfer as jest.Mock).mockImplementation(async (record: any) => {
    record.status = "confirmed";
    return record;
  });
  (TonTransfer.countDocuments as jest.Mock).mockResolvedValue(0);
  (getTonBalanceUnits as jest.Mock).mockResolvedValue(100_000_000n);
  (deriveTonAccount as jest.Mock).mockResolvedValue({ address: "0:derived" });
  (resolveTonAccount as jest.Mock).mockResolvedValue({ address: "0:sender" });
});

describe("resolveAsset", () => {
  test("serves TON only with the 0.05 float and 0.001 min", async () => {
    const asset = await tonAdapter("ton").resolveAsset();
    expect(asset.tokenSymbol).toBe("TON");
    expect(asset.tokenDecimals).toBe(9);
    expect(asset.gasFloatUnits).toBe("50000000");
    expect(asset.minAmountUnits).toBe(1_000_000n);
    expect(asset.maxAmountUnits).toBe(mainnetConfig.maxSendUnits);
    await expect(tonAdapter("ton").resolveAsset("USDT")).rejects.toMatchObject({
      code: "GIFT_TOKEN_UNAVAILABLE",
      status: 400,
    });
  });

  test("assertAvailable maps a closed gate to a 503", () => {
    (getTonConfig as jest.Mock).mockReturnValue({
      ...mainnetConfig,
      transfersEnabled: false,
    });
    try {
      tonAdapter("ton").assertAvailable();
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toMatchObject({ code: "GIFT_NETWORK_UNAVAILABLE", status: 503 });
    }
  });
});

describe("claim destination", () => {
  test("accepts raw addresses and stores the canonical form", () => {
    const raw = "0:" + "11".repeat(32);
    expect(tonAdapter("ton").validateClaimAddress(raw)).toBe(raw);
  });

  test("rejects junk, EVM and wrong-network addresses as INVALID_DESTINATION", () => {
    const adapter = tonAdapter("ton");
    for (const bad of [
      "not-an-address",
      "0x1111111111111111111111111111111111111111",
      "0:" + "zz".repeat(32),
    ]) {
      try {
        adapter.validateClaimAddress(bad);
        throw new Error(`expected ${bad} to be rejected`);
      } catch (error) {
        expect(error).toMatchObject({ code: "INVALID_DESTINATION" });
      }
    }
  });
});

describe("funding and payout legs", () => {
  test("funding keys are stable per gift and per leg", async () => {
    const adapter = tonAdapter("ton");
    const sender = { _id: "640000000000000000000001", privateKey: `0x${"11".repeat(32)}` };

    await adapter.submitFunding(sender, gift as any, "funding_amount");
    expect(submitTonTransfer).toHaveBeenLastCalledWith(
      sender,
      "mainnet",
      { recipientIdentifier: gift.escrow.address, amount: "1.5" },
      `gift-fund-amount-${String(gift._id)}`,
    );

    await adapter.submitFunding(sender, gift as any, "funding_gas");
    expect(submitTonTransfer).toHaveBeenLastCalledWith(
      sender,
      "mainnet",
      { recipientIdentifier: gift.escrow.address, amount: "0.05" },
      `gift-fund-gas-${String(gift._id)}`,
    );
  });

  test("payout keys count escrow-owned rows only", async () => {
    (TonTransfer.countDocuments as jest.Mock).mockResolvedValue(2);
    await tonAdapter("ton").submitPayout(gift as any, "0:" + "cc".repeat(32));
    expect(submitTonTransfer).toHaveBeenLastCalledWith(
      { _id: gift._id, privateKey: gift.escrow.privateKey },
      "mainnet",
      {
        recipientIdentifier: "0:" + "cc".repeat(32),
        amount: "1.5",
      },
      `gift-payout-${String(gift._id)}-3`,
    );
  });

  test("refund legs send the right token amount back to the sender", async () => {
    const adapter = tonAdapter("ton");
    (TonTransfer.countDocuments as jest.Mock)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);

    await adapter.submitRefund(gift as any, "refund_amount", "0");
    expect(submitTonTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ _id: gift._id }),
      "mainnet",
      { recipientIdentifier: gift.senderAddress, amount: "1.5" },
      `gift-refund_amount-${String(gift._id)}-1`,
    );

    await adapter.submitRefund(gift as any, "refund_gas", "0.05");
    expect(submitTonTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ _id: gift._id }),
      "mainnet",
      { recipientIdentifier: gift.senderAddress, amount: "0.05" },
      `gift-refund_gas-${String(gift._id)}-2`,
    );
  });

  test("typed TON payment errors pass through; others become 502 gift failures", async () => {
    const adapter = tonAdapter("ton");
    const sender = { _id: "640000000000000000000001", privateKey: `0x${"11".repeat(32)}` };

    const typed = new TonPaymentError("PAYMENT_IN_PROGRESS", "in progress", 409);
    (submitTonTransfer as jest.Mock).mockRejectedValueOnce(typed);
    await expect(adapter.submitFunding(sender, gift as any, "funding_amount")).rejects.toBe(typed);

    (submitTonTransfer as jest.Mock).mockRejectedValueOnce(new Error("rpc down"));
    await expect(adapter.submitFunding(sender, gift as any, "funding_amount")).rejects.toMatchObject({
      code: "GIFT_SUBMIT_FAILED",
      status: 502,
    });
  });
});

describe("quoteSweep and awaitTransfer", () => {
  test("quotes the balance above the gas float and nulls otherwise", async () => {
    const giftWithFloat = { ...gift, gasFloatUnits: "50000000" };
    (getTonBalanceUnits as jest.Mock).mockResolvedValue(100_000_000n);
    await expect(tonAdapter("ton").quoteSweep(giftWithFloat as any)).resolves.toBe("0.05");
    (getTonBalanceUnits as jest.Mock).mockResolvedValue(50_000_000n);
    await expect(tonAdapter("ton").quoteSweep(giftWithFloat as any)).resolves.toBeNull();
  });

  test("awaits through reconciliation to a terminal state", async () => {
    const adapter = tonAdapter("ton");
    const pending = transferRecord({ status: "submitted" });
    (TonTransfer.findById as jest.Mock)
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(pending);
    await expect(adapter.awaitTransfer("id", 0)).resolves.toBe("confirmed");
    expect(reconcileTonTransfer).toHaveBeenCalled();

    (TonTransfer.findById as jest.Mock).mockResolvedValue(
      transferRecord({ status: "failed" }),
    );
    await expect(adapter.awaitTransfer("id", 0)).resolves.toBe("failed");
  });
});

describe("retry classification", () => {
  test("only in-progress idempotency races are retryable", () => {
    const adapter = tonAdapter("ton");
    expect(
      adapter.isRetryableSubmitError(
        new TonPaymentError("PAYMENT_IN_PROGRESS", "busy", 409),
      ),
    ).toBe(true);
    expect(
      adapter.isRetryableSubmitError(new TonPaymentError("INVALID_ADDRESS", "bad", 400)),
    ).toBe(false);
    expect(adapter.isRetryableSubmitError(new Error("Idempotency-Key already used"))).toBe(true);
    expect(adapter.isRetryableSubmitError(new Error("boom"))).toBe(false);
  });
});
