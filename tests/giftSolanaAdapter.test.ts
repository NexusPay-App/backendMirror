jest.mock("../src/config/solana", () => {
  const actual = jest.requireActual("../src/config/solana");
  return { ...actual, getSolanaConfig: jest.fn() };
});
jest.mock("../src/models/chainTransfer", () => ({
  ChainTransfer: {
    findById: jest.fn(),
    findOne: jest.fn(),
    countDocuments: jest.fn(),
  },
}));
jest.mock("../src/services/solanaTransfers", () => ({
  submitSolanaTransfer: jest.fn(),
  reconcileSolanaTransfer: jest.fn(),
}));
jest.mock("../src/services/solanaWallet", () => ({
  deriveSolanaAccount: jest.fn(),
  getSolanaBalanceUnits: jest.fn(),
  resolveSolanaAccount: jest.fn(),
}));

import { getSolanaConfig } from "../src/config/solana";
import { ChainTransfer } from "../src/models/chainTransfer";
import {
  reconcileSolanaTransfer,
  submitSolanaTransfer,
} from "../src/services/solanaTransfers";
import {
  deriveSolanaAccount,
  getSolanaBalanceUnits,
  resolveSolanaAccount,
} from "../src/services/solanaWallet";
import { ChainPaymentError } from "../src/services/chainErrors";
import { solanaAdapter } from "../src/services/giftChains/solana";

const mainnetConfig = {
  enabled: true,
  transfersEnabled: true,
  name: "Solana",
  minSendUnits: 1n,
};

const gift = {
  _id: "6400000000000000000000ff",
  network: "solana",
  tokenSymbol: "USDC",
  amount: "1.5",
  gasFloatUnits: "3000000",
  senderAddress: "SenderAddress111111111111111111111111111",
  escrow: {
    address: "EscrowAddress1111111111111111111111111111",
    privateKey: `0x${"22".repeat(32)}`,
  },
};

function transferRecord(overrides: Record<string, unknown> = {}) {
  const record: any = {
    _id: "6400000000000000000000aa",
    status: "submitted",
    transactionHash: "solhash",
    save: jest.fn(async function (this: any) {
      return this;
    }),
    ...overrides,
  };
  record.select = jest.fn(async () => record);
  return record;
}

beforeEach(() => {
  delete process.env.GIFT_SOLANA_GAS_FLOAT;
  (getSolanaConfig as jest.Mock).mockReturnValue(mainnetConfig);
  (submitSolanaTransfer as jest.Mock).mockResolvedValue(transferRecord());
  (reconcileSolanaTransfer as jest.Mock).mockImplementation(async (record: any) => {
    record.status = "confirmed";
    return record;
  });
  (ChainTransfer.countDocuments as jest.Mock).mockResolvedValue(0);
  (getSolanaBalanceUnits as jest.Mock).mockResolvedValue(10_000_000n);
  (deriveSolanaAccount as jest.Mock).mockResolvedValue({ address: "Derived111111111111111111111111111111111" });
  (resolveSolanaAccount as jest.Mock).mockResolvedValue({ address: "Sender1111111111111111111111111111111111" });
});

describe("resolveAsset", () => {
  test("defaults to USDT on mainnet with a 0.003 SOL float", async () => {
    const asset = await solanaAdapter("solana").resolveAsset();
    expect(asset.tokenSymbol).toBe("USDT");
    expect(asset.tokenDecimals).toBe(6);
    expect(asset.nativeSymbol).toBe("SOL");
    expect(asset.gasFloatUnits).toBe("3000000");
    expect(asset.minAmountUnits).toBe(1n);
    expect(asset.maxAmountUnits).toBe(2n ** 255n);
  });

  test("native SOL gifts require the rent-exempt minimum", async () => {
    const asset = await solanaAdapter("solana").resolveAsset("SOL");
    expect(asset.tokenSymbol).toBe("SOL");
    expect(asset.tokenDecimals).toBe(9);
    expect(asset.minAmountUnits).toBe(1_000_000n);
  });

  test("testnet serves SOL only", async () => {
    (getSolanaConfig as jest.Mock).mockReturnValue({
      ...mainnetConfig,
      minSendUnits: 1n,
    });
    const asset = await solanaAdapter("solana-testnet").resolveAsset();
    expect(asset.tokenSymbol).toBe("SOL");
    await expect(
      solanaAdapter("solana-testnet").resolveAsset("USDC"),
    ).rejects.toMatchObject({ code: "GIFT_TOKEN_UNAVAILABLE", status: 400 });
  });
});

describe("claim destination", () => {
  test("normalizes a valid base58 public key", async () => {
    const systemProgram = "11111111111111111111111111111111";
    await expect(
      solanaAdapter("solana").validateClaimAddress(systemProgram),
    ).resolves.toBe(systemProgram);
  });

  test("rejects non-addresses as INVALID_DESTINATION", async () => {
    await expect(
      solanaAdapter("solana").validateClaimAddress("not-an-address"),
    ).rejects.toMatchObject({ code: "INVALID_DESTINATION" });
    await expect(solanaAdapter("solana").validateClaimAddress("")).rejects.toMatchObject({
      code: "INVALID_DESTINATION",
    });
  });
});

describe("funding and payout legs", () => {
  test("funding keys are stable and carry the right asset per leg", async () => {
    const adapter = solanaAdapter("solana");
    const sender = { _id: "640000000000000000000001", privateKey: `0x${"11".repeat(32)}` };

    await adapter.submitFunding(sender, gift as any, "funding_amount");
    expect(submitSolanaTransfer).toHaveBeenLastCalledWith(
      sender,
      "mainnet",
      {
        recipientIdentifier: gift.escrow.address,
        amount: "1.5",
        asset: "USDC",
      },
      `gift-fund-amount-${String(gift._id)}`,
    );

    await adapter.submitFunding(sender, gift as any, "funding_gas");
    expect(submitSolanaTransfer).toHaveBeenLastCalledWith(
      sender,
      "mainnet",
      {
        recipientIdentifier: gift.escrow.address,
        amount: "0.003",
        asset: "SOL",
      },
      `gift-fund-gas-${String(gift._id)}`,
    );
  });

  test("payout keys count escrow-owned rows only", async () => {
    (ChainTransfer.countDocuments as jest.Mock).mockResolvedValue(1);
    await solanaAdapter("solana").submitPayout(gift as any, "Dest11111111111111111111111111111111111");
    expect(submitSolanaTransfer).toHaveBeenLastCalledWith(
      { _id: gift._id, privateKey: gift.escrow.privateKey },
      "mainnet",
      {
        recipientIdentifier: "Dest11111111111111111111111111111111111",
        amount: "1.5",
        asset: "USDC",
      },
      `gift-payout-${String(gift._id)}-2`,
    );
  });

  test("refund legs use the gift token for the amount and SOL for gas", async () => {
    const adapter = solanaAdapter("solana");
    (ChainTransfer.countDocuments as jest.Mock)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);

    await adapter.submitRefund(gift as any, "refund_amount", "0");
    expect(submitSolanaTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ _id: gift._id }),
      "mainnet",
      { recipientIdentifier: gift.senderAddress, amount: "1.5", asset: "USDC" },
      `gift-refund_amount-${String(gift._id)}-1`,
    );

    await adapter.submitRefund(gift as any, "refund_gas", "0.003");
    expect(submitSolanaTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ _id: gift._id }),
      "mainnet",
      { recipientIdentifier: gift.senderAddress, amount: "0.003", asset: "SOL" },
      `gift-refund_gas-${String(gift._id)}-2`,
    );
  });

  test("typed chain payment errors pass through; others become 502", async () => {
    const adapter = solanaAdapter("solana");
    const sender = { _id: "640000000000000000000001", privateKey: `0x${"11".repeat(32)}` };

    const typed = new ChainPaymentError("PAYMENT_IN_PROGRESS", "busy", 409);
    (submitSolanaTransfer as jest.Mock).mockRejectedValueOnce(typed);
    await expect(adapter.submitFunding(sender, gift as any, "funding_amount")).rejects.toBe(typed);

    (submitSolanaTransfer as jest.Mock).mockRejectedValueOnce(new Error("rpc down"));
    await expect(adapter.submitFunding(sender, gift as any, "funding_amount")).rejects.toMatchObject({
      code: "GIFT_SUBMIT_FAILED",
      status: 502,
    });
  });
});

describe("quoteSweep and awaitTransfer", () => {
  test("quotes the balance above the gas float", async () => {
    (getSolanaBalanceUnits as jest.Mock).mockResolvedValue(10_000_000n);
    await expect(solanaAdapter("solana").quoteSweep(gift as any)).resolves.toBe("0.007");
    (getSolanaBalanceUnits as jest.Mock).mockResolvedValue(3_000_000n);
    await expect(solanaAdapter("solana").quoteSweep(gift as any)).resolves.toBeNull();
  });

  test("awaits through reconciliation to a terminal state", async () => {
    const adapter = solanaAdapter("solana");
    const pending = transferRecord({ status: "submitted" });
    (ChainTransfer.findById as jest.Mock)
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(pending);
    await expect(adapter.awaitTransfer("id", 0)).resolves.toBe("confirmed");
    expect(reconcileSolanaTransfer).toHaveBeenCalled();

    (ChainTransfer.findById as jest.Mock).mockResolvedValue(
      transferRecord({ status: "failed" }),
    );
    await expect(adapter.awaitTransfer("id", 0)).resolves.toBe("failed");
  });
});

describe("retry classification", () => {
  test("only in-progress idempotency races are retryable", () => {
    const adapter = solanaAdapter("solana");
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
