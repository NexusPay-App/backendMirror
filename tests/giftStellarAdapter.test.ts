jest.mock("../src/config/stellar", () => ({
  STELLAR_DECIMALS: 7,
  getStellarConfig: jest.fn(),
}));
jest.mock("../src/models/chainTransfer", () => ({
  ChainTransfer: {
    findById: jest.fn(),
    findOne: jest.fn(),
    countDocuments: jest.fn(),
  },
}));
jest.mock("../src/services/stellarTransfers", () => ({
  submitStellarTransfer: jest.fn(),
  reconcileStellarTransfer: jest.fn(),
}));
jest.mock("../src/services/stellarWallet", () => ({
  deriveStellarAccount: jest.fn(),
  getStellarBalanceUnits: jest.fn(),
  resolveStellarAccount: jest.fn(),
}));

import { StrKey } from "@stellar/stellar-sdk";
import { getStellarConfig } from "../src/config/stellar";
import { ChainTransfer } from "../src/models/chainTransfer";
import {
  reconcileStellarTransfer,
  submitStellarTransfer,
} from "../src/services/stellarTransfers";
import {
  deriveStellarAccount,
  getStellarBalanceUnits,
  resolveStellarAccount,
} from "../src/services/stellarWallet";
import { ChainPaymentError } from "../src/services/chainErrors";
import { stellarAdapter } from "../src/services/giftChains/stellar";

const mainnetConfig = {
  enabled: true,
  transfersEnabled: true,
  name: "Stellar",
  reserveUnits: 10_000_000n,
  minSendUnits: 10_000_000n,
  maxSendUnits: 1_000_000_000_000n,
};

const recipientG = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
const senderG = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));

const gift = {
  _id: "6400000000000000000000ff",
  network: "stellar",
  tokenSymbol: "XLM",
  amount: "5",
  gasFloatUnits: "11000000",
  senderAddress: senderG,
  escrow: {
    address: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3)),
    privateKey: `0x${"22".repeat(32)}`,
  },
};

function transferRecord(overrides: Record<string, unknown> = {}) {
  const record: any = {
    _id: "6400000000000000000000aa",
    status: "submitted",
    transactionHash: "stellarhash",
    save: jest.fn(async function (this: any) {
      return this;
    }),
    ...overrides,
  };
  record.select = jest.fn(async () => record);
  return record;
}

beforeEach(() => {
  delete process.env.GIFT_STELLAR_GAS_FLOAT;
  (getStellarConfig as jest.Mock).mockReturnValue(mainnetConfig);
  (submitStellarTransfer as jest.Mock).mockResolvedValue(transferRecord());
  (reconcileStellarTransfer as jest.Mock).mockImplementation(async (record: any) => {
    record.status = "confirmed";
    return record;
  });
  (ChainTransfer.countDocuments as jest.Mock).mockResolvedValue(0);
  (getStellarBalanceUnits as jest.Mock).mockResolvedValue(200_000_000n);
  (deriveStellarAccount as jest.Mock).mockResolvedValue({ address: senderG });
  (resolveStellarAccount as jest.Mock).mockResolvedValue({ address: senderG });
});

describe("resolveAsset", () => {
  test("serves XLM only with a 1.1 float and the 1 XLM min", async () => {
    const asset = await stellarAdapter("stellar").resolveAsset();
    expect(asset.tokenSymbol).toBe("XLM");
    expect(asset.tokenDecimals).toBe(7);
    expect(asset.gasFloatUnits).toBe("11000000");
    expect(asset.minAmountUnits).toBe(mainnetConfig.reserveUnits);
    expect(asset.maxAmountUnits).toBe(2n ** 255n);
    await expect(stellarAdapter("stellar").resolveAsset("USDC")).rejects.toMatchObject({
      code: "GIFT_TOKEN_UNAVAILABLE",
      status: 400,
    });
  });

  test("assertAvailable maps a closed gate to a 503", () => {
    (getStellarConfig as jest.Mock).mockReturnValue({
      ...mainnetConfig,
      transfersEnabled: false,
    });
    try {
      stellarAdapter("stellar").assertAvailable();
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toMatchObject({ code: "GIFT_NETWORK_UNAVAILABLE", status: 503 });
    }
  });
});

describe("claim destination", () => {
  test("accepts ed25519 public keys and rejects junk", () => {
    const adapter = stellarAdapter("stellar");
    expect(adapter.validateClaimAddress(recipientG)).toBe(recipientG);
    try {
      adapter.validateClaimAddress("not-an-address");
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_DESTINATION" });
    }
  });
});

describe("funding and payout legs", () => {
  test("funding keys are stable and gas floats go out as XLM", async () => {
    const adapter = stellarAdapter("stellar");
    const sender = { _id: "640000000000000000000001", privateKey: `0x${"11".repeat(32)}` };

    await adapter.submitFunding(sender, gift as any, "funding_amount");
    expect(submitStellarTransfer).toHaveBeenLastCalledWith(
      sender,
      "mainnet",
      { recipientIdentifier: gift.escrow.address, amount: "5" },
      `gift-fund-amount-${String(gift._id)}`,
    );

    await adapter.submitFunding(sender, gift as any, "funding_gas");
    expect(submitStellarTransfer).toHaveBeenLastCalledWith(
      sender,
      "mainnet",
      { recipientIdentifier: gift.escrow.address, amount: "1.1" },
      `gift-fund-gas-${String(gift._id)}`,
    );
  });

  test("payout keys count escrow-owned rows only", async () => {
    (ChainTransfer.countDocuments as jest.Mock).mockResolvedValue(1);
    await stellarAdapter("stellar").submitPayout(gift as any, recipientG);
    expect(submitStellarTransfer).toHaveBeenLastCalledWith(
      { _id: gift._id, privateKey: gift.escrow.privateKey },
      "mainnet",
      { recipientIdentifier: recipientG, amount: "5" },
      `gift-payout-${String(gift._id)}-2`,
    );
  });

  test("refund legs send XLM back to the sender", async () => {
    const adapter = stellarAdapter("stellar");
    (ChainTransfer.countDocuments as jest.Mock)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);

    await adapter.submitRefund(gift as any, "refund_amount", "0");
    expect(submitStellarTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ _id: gift._id }),
      "mainnet",
      { recipientIdentifier: gift.senderAddress, amount: "5" },
      `gift-refund_amount-${String(gift._id)}-1`,
    );

    await adapter.submitRefund(gift as any, "refund_gas", "1.1");
    expect(submitStellarTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ _id: gift._id }),
      "mainnet",
      { recipientIdentifier: gift.senderAddress, amount: "1.1" },
      `gift-refund_gas-${String(gift._id)}-2`,
    );
  });

  test("typed chain payment errors pass through; others become 502", async () => {
    const adapter = stellarAdapter("stellar");
    const sender = { _id: "640000000000000000000001", privateKey: `0x${"11".repeat(32)}` };

    const typed = new ChainPaymentError("PAYMENT_IN_PROGRESS", "busy", 409);
    (submitStellarTransfer as jest.Mock).mockRejectedValueOnce(typed);
    await expect(adapter.submitFunding(sender, gift as any, "funding_amount")).rejects.toBe(typed);

    (submitStellarTransfer as jest.Mock).mockRejectedValueOnce(new Error("horizon down"));
    await expect(adapter.submitFunding(sender, gift as any, "funding_amount")).rejects.toMatchObject({
      code: "GIFT_SUBMIT_FAILED",
      status: 502,
    });
  });
});

describe("quoteSweep and awaitTransfer", () => {
  test("quotes the balance above the gas float", async () => {
    (getStellarBalanceUnits as jest.Mock).mockResolvedValue(200_000_000n);
    await expect(stellarAdapter("stellar").quoteSweep(gift as any)).resolves.toBe("18.9");
    (getStellarBalanceUnits as jest.Mock).mockResolvedValue(11_000_000n);
    await expect(stellarAdapter("stellar").quoteSweep(gift as any)).resolves.toBeNull();
  });

  test("awaits through reconciliation to a terminal state", async () => {
    const adapter = stellarAdapter("stellar");
    const pending = transferRecord({ status: "submitted" });
    (ChainTransfer.findById as jest.Mock)
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(pending);
    await expect(adapter.awaitTransfer("id", 0)).resolves.toBe("confirmed");
    expect(reconcileStellarTransfer).toHaveBeenCalled();

    (ChainTransfer.findById as jest.Mock).mockResolvedValue(
      transferRecord({ status: "failed" }),
    );
    await expect(adapter.awaitTransfer("id", 0)).resolves.toBe("failed");
  });
});

describe("retry classification", () => {
  test("only in-progress idempotency races are retryable", () => {
    const adapter = stellarAdapter("stellar");
    expect(
      adapter.isRetryableSubmitError(
        new ChainPaymentError("PAYMENT_IN_PROGRESS", "busy", 409),
      ),
    ).toBe(true);
    expect(
      adapter.isRetryableSubmitError(new ChainPaymentError("INVALID_PAYMENT", "bad", 400)),
    ).toBe(false);
    expect(adapter.isRetryableSubmitError(new Error("Idempotency-Key already used"))).toBe(true);
    expect(adapter.isRetryableSubmitError(new Error("boom"))).toBe(false);
  });
});
