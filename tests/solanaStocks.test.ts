jest.mock("../src/stocks/market", () => {
  const actual = jest.requireActual("../src/stocks/market");
  return {
    ...actual,
    getStockSnapshot: jest.fn(),
  };
});

jest.mock("../src/stocks/jupiterClient", () => ({
  requestJupiterQuote: jest.fn(),
  buildJupiterSwap: jest.fn(),
}));

jest.mock("../src/services/solanaWallet", () => ({
  resolveSolanaAccount: jest.fn(),
  getSolanaAssetBalanceUnits: jest.fn(),
  getSolanaBalanceUnits: jest.fn(),
}));

jest.mock("../src/stocks/stockOrder", () => ({
  StockOrder: {
    findOne: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
  },
  STOCK_ACTIVE_STATUSES: [
    'preparing',
    'submitted',
    'pending',
    'review',
  ],
}));

jest.mock("../src/stocks/controls", () => ({
  assertStockTradingEnabled: jest.fn(async () => ({ enabled: true })),
  stockTradingStatus: jest.fn(async () => ({ enabled: true })),
  setStockTradingEnabled: jest.fn(async () => ({ enabled: true })),
}));

jest.mock("../src/stocks/limits", () => ({
  assertStockBetaAccess: jest.fn(),
  assertStockDailyCap: jest.fn(async () => undefined),
  betaAccessAllowed: () => true,
  dailyNotionalUsedUsd: jest.fn(async () => 0),
}));

jest.mock("../src/stocks/ipGeo", () => ({
  assertStockRegionAllowed: jest.fn(() => ''),
  requestCountry: () => '',
}));

jest.mock("../src/stocks/consent", () => ({
  requireStockConsent: jest.fn(async () => ({ accepted: true })),
  stockConsentState: jest.fn(async () => ({ accepted: true })),
  recordStockConsent: jest.fn(async () => ({ accepted: true })),
}));

jest.mock("../src/stocks/solFunding", () => ({
  ensureStockSolFunding: jest.fn(async () => ({
    sponsoredUnits: 0n,
    createdTokenAccount: false,
    sponsored: false,
  })),
  stockSolShortfallError: () =>
    new (require('../src/services/chainErrors').ChainPaymentError)(
      'INSUFFICIENT_BALANCE',
      'Keep at least 0.01 SOL in this account to pay the swap fee and token-account rent.',
      400,
    ),
  stockSolSponsorshipEnabled: () => false,
}));

jest.mock("../src/stocks/observability", () => ({
  stockLog: jest.fn(),
  stockAlert: jest.fn(async () => undefined),
}));

jest.mock("../src/services/walletKey", () => ({
  withWalletKey: jest.fn(
    async (
      _userKey: string,
      _userId: string,
      fn: (key: { publicKey: Buffer; sign: (payload: Buffer) => Buffer }) => unknown,
    ) => fn({ publicKey: Buffer.alloc(32, 2), sign: () => Buffer.alloc(64, 7) }),
  ),
}));

jest.mock("@solana/web3.js", () => {
  class PublicKey {
    value: string;
    constructor(value: unknown) {
      this.value =
        typeof value === "string" ? value : Buffer.from(value as Uint8Array).toString("hex");
    }
    toBase58() {
      return this.value;
    }
  }
  class VersionedTransaction {
    message = { serialize: () => Buffer.alloc(16) };
    signatures: Buffer[] = [];
    static deserialize() {
      return new VersionedTransaction();
    }
    addSignature(_key: unknown, signature: Buffer) {
      this.signatures = [Buffer.from(signature)];
    }
    serialize() {
      return Buffer.alloc(4);
    }
  }
  class Connection {
    async simulateTransaction() {
      return { value: { err: null } };
    }
    async sendRawTransaction() {
      return "sent-signature";
    }
  }
  return { Connection, PublicKey, VersionedTransaction };
});

import {
  displayToRawUnits,
  multiplierPpm,
  rawToDisplayUnits,
  resolveScaledMultiplier,
} from "../src/stocks/market";
import { getStockSnapshot } from "../src/stocks/market";
import { assertStockEligible, restrictedCountries } from "../src/stocks/compliance";
import {
  NON_SERVICEABLE_COUNTRY_CODES,
  PROHIBITED_COUNTRY_CODES,
} from "../src/stocks/restrictedCountries.generated";
import { buildJupiterSwap, requestJupiterQuote } from "../src/stocks/jupiterClient";
import { STOCK_ASSETS as REGISTRY } from "../src/stocks/solanaAssets.config";
import { StockOrder } from "../src/stocks/stockOrder";
import {
  getSolanaAssetBalanceUnits,
  getSolanaBalanceUnits,
  resolveSolanaAccount,
} from "../src/services/solanaWallet";
import { quoteStockOrder, submitStockOrder } from "../src/stocks/stockOrders";

const user = {
  _id: "640000000000000000000001",
  privateKey: `0x${"11".repeat(32)}`,
  country: "KE",
};

const snapshot = {
  symbol: "AAPLx",
  name: "Apple xStock",
  mint: "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp",
  decimals: 8,
  available: true,
  priceUsd: 245.67,
  multiplier: 1.1,
  multiplierSource: "on-chain" as const,
  tradingHalted: false,
  paused: false,
};

function ledgerRecord(overrides: Record<string, unknown> = {}) {
  return {
    _id: "6400000000000000000000aa",
    status: "preparing",
    save: jest.fn(async function (this: any) {
      return this;
    }),
    ...overrides,
  } as any;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.STOCKS_ENABLED = "true";
  process.env.STOCKS_ALLOW_UNVERIFIED_GEO = "false";
  process.env.STOCK_MIN_NOTIONAL_USD = "1";
  process.env.STOCK_MAX_NOTIONAL_USD = "5000";
  process.env.STOCK_MAX_QUOTE_DEVIATION_BPS = "100000";

  (getStockSnapshot as jest.Mock).mockResolvedValue(snapshot);
  (resolveSolanaAccount as jest.Mock).mockResolvedValue({
    address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
  });
  (getSolanaAssetBalanceUnits as jest.Mock).mockResolvedValue(1_000_000_000n);
  (getSolanaBalanceUnits as jest.Mock).mockResolvedValue(100_000_000n);
  (StockOrder.findOne as jest.Mock).mockResolvedValue(null);
  (StockOrder.create as jest.Mock).mockImplementation(async (fields: any) =>
    ledgerRecord(fields),
  );
  (requestJupiterQuote as jest.Mock).mockResolvedValue({
    inputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    inAmount: "10000000",
    outputMint: "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp",
    outAmount: "100000000",
    otherAmountThreshold: "99000000",
    swapMode: "ExactIn",
    slippageBps: 50,
    priceImpactPct: "0.02",
    routePlan: [],
  });
  (buildJupiterSwap as jest.Mock).mockResolvedValue({
    swapTransaction: Buffer.from("swap").toString("base64"),
    simulationError: null,
  });
});

afterEach(() => {
  delete process.env.STOCKS_RESTRICTED_COUNTRIES;
  delete process.env.STOCKS_ENABLED;
  delete process.env.STOCKS_ALLOW_UNVERIFIED_GEO;
  delete process.env.STOCK_MIN_NOTIONAL_USD;
  delete process.env.STOCK_MAX_NOTIONAL_USD;
  delete process.env.STOCK_MAX_QUOTE_DEVIATION_BPS;
});

describe("tokenized stock registry", () => {
  test("ships exactly the five V1 tickers with issuer-verified mints", () => {
    expect(REGISTRY.map(asset => asset.symbol)).toEqual([
      "AAPLx",
      "NVDAx",
      "TSLAx",
      "MSFTx",
      "AMZNx",
    ]);
    expect(REGISTRY.map(asset => asset.mint)).toEqual([
      "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp",
      "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh",
      "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB",
      "XspzcW1PRtgf6Wj92HCiZdjzKCyFekVD8P5Ueh3dRMX",
      "Xs3eBt7uRfJX8QUs4suhyU8p2M6DoUDrJyWBa8LLZsg",
    ]);
    for (const asset of REGISTRY) {
      expect(asset.tokenProgram).toBe("token-2022");
      // Verified on chain: xStocks use 8 decimals, unlike 6-decimal stablecoins.
      expect(asset.decimals).toBe(8);
    }
    expect(REGISTRY).toHaveLength(5);
  });
});

describe("multiplier maths", () => {
  test("scales raw to displayed and back without rounding down", () => {
    const ppm = multiplierPpm(1.1);
    expect(ppm).toBe(1_100_000_000n);
    // 10 raw tokens at 1.1x display as 11.
    expect(rawToDisplayUnits(10_000_000n, ppm)).toBe(11_000_000n);
    // Requesting 5.5 displayed needs 5 raw tokens exactly.
    expect(displayToRawUnits(5_500_000n, ppm)).toBe(5_000_000n);
    // A fractional requirement rounds up so the user always receives enough.
    expect(displayToRawUnits(1n, ppm)).toBe(1n);
  });

  test("refuses a missing or non-positive multiplier", () => {
    expect(() => multiplierPpm(0)).toThrow();
    expect(() => multiplierPpm(Number.NaN)).toThrow();
  });
});

describe("stock compliance", () => {
  test("blocks restricted jurisdictions by request country", async () => {
    const ipGeo = require('../src/stocks/ipGeo');
    ipGeo.assertStockRegionAllowed.mockImplementationOnce(() => {
      throw new (require('../src/services/chainErrors').ChainPaymentError)(
        'GEO_RESTRICTED',
        'Tokenized stocks are not available in your jurisdiction.',
        403,
      );
    });
    await expect(
      assertStockEligible(user, { headers: { 'cf-ipcountry': 'US' } }),
    ).rejects.toMatchObject({ code: 'GEO_RESTRICTED', status: 403 });
  });

  test("does not require a country of residence", async () => {
    await expect(assertStockEligible({ ...user, country: undefined })).resolves.toMatchObject({
      country: '',
    });
  });
});

describe("quoteStockOrder", () => {
  test("prices a check-in and reports displayed stock units", async () => {
    const quote = await quoteStockOrder(user, {
      symbol: "AAPLx",
      side: "check-in",
      stablecoin: "USDC",
      amount: "10",
    });

    expect(quote.inputSymbol).toBe("USDC");
    expect(quote.inputAmount).toBe("10");
    expect(quote.outputSymbol).toBe("AAPLx");
    // 1.0 raw xStock (8 decimals) at 1.1x displays as 1.1.
    expect(quote.outputAmount).toBe("1.1");
    expect(quote.minimumReceived).toBe("1.089");
    expect(quote.stablecoin).toBe("USDC");
    expect(quote.indicative).toBe(true);
  });

  test("converts a share quantity to raw units before quoting a check-out", async () => {
    (requestJupiterQuote as jest.Mock).mockResolvedValue({
      inputMint: "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp",
      inAmount: "5000000",
      outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      outAmount: "1200000",
      otherAmountThreshold: "1190000",
      swapMode: "ExactIn",
      slippageBps: 50,
      priceImpactPct: "0",
      routePlan: [],
    });

    const quote = await quoteStockOrder(user, {
      symbol: "AAPLx",
      side: "check-out",
      stablecoin: "USDT",
      amount: "5.5",
    });

    expect(requestJupiterQuote).toHaveBeenCalledWith(
      expect.objectContaining({ amountUnits: 500_000_000n }),
    );
    expect(quote.inputSymbol).toBe("AAPLx");
    expect(quote.outputSymbol).toBe("USDT");
    expect(quote.outputAmount).toBe("1.2");
  });

  test("rejects a ticker outside the registry before any swap call", async () => {
    await expect(
      quoteStockOrder(user, {
        symbol: "DOGEx",
        side: "check-in",
        stablecoin: "USDC",
        amount: "10",
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_ASSET" });
    expect(requestJupiterQuote).not.toHaveBeenCalled();
  });

  test("refuses a paused token", async () => {
    (getStockSnapshot as jest.Mock).mockResolvedValue({ ...snapshot, paused: true });

    await expect(
      quoteStockOrder(user, {
        symbol: "AAPLx",
        side: "check-in",
        stablecoin: "USDC",
        amount: "10",
      }),
    ).rejects.toMatchObject({ code: "MARKET_UNAVAILABLE", status: 409 });
    expect(requestJupiterQuote).not.toHaveBeenCalled();
  });

  test("refuses an order above the per-order cap", async () => {
    await expect(
      quoteStockOrder(user, {
        symbol: "AAPLx",
        side: "check-in",
        stablecoin: "USDC",
        amount: "6000",
      }),
    ).rejects.toMatchObject({ code: "CAP_EXCEEDED" });
  });
});

describe("submitStockOrder", () => {
  const key = "stock-check-in-6400000000000000aa";

  test("simulates, signs, persists the signature, then broadcasts", async () => {
    const order = await submitStockOrder(
      user,
      { symbol: "AAPLx", side: "check-in", stablecoin: "USDC", amount: "10" },
      key,
    );

    expect(buildJupiterSwap).toHaveBeenCalledWith(expect.anything(), expect.any(String));
    expect(order.status).toBe("pending");
    expect(order.signedHash).toBeDefined();
    expect(order.transactionHash).toBe("sent-signature");
    expect(order.save).toHaveBeenCalled();
    expect(order.stablecoin).toBe("USDC");
    expect(order.symbol).toBe("AAPLx");
  });

  test("returns the existing order for the same key and payload", async () => {
    const existing = ledgerRecord({ fingerprint: expect.any(String) });
    (StockOrder.findOne as jest.Mock).mockResolvedValueOnce(null);
    (StockOrder.create as jest.Mock).mockResolvedValueOnce(existing);
    const first = await submitStockOrder(
      user,
      { symbol: "AAPLx", side: "check-in", stablecoin: "USDC", amount: "10" },
      key,
    );

    const { createHash } = require("node:crypto");
    const print = createHash("sha256")
      .update(
        JSON.stringify(["stocks", "mainnet", "check-in", "AAPLx", "USDC", "10"]),
      )
      .digest("hex");
    existing.fingerprint = print;

    (StockOrder.findOne as jest.Mock).mockResolvedValueOnce(existing);
    const second = await submitStockOrder(
      user,
      { symbol: "AAPLx", side: "check-in", stablecoin: "USDC", amount: "10" },
      key,
    );

    expect(second).toBe(first);
    expect(StockOrder.create).toHaveBeenCalledTimes(1);
  });

  test("rejects an unstable idempotency key before quoting", async () => {
    await expect(
      submitStockOrder(
        user,
        { symbol: "AAPLx", side: "check-in", stablecoin: "USDC", amount: "10" },
        "short",
      ),
    ).rejects.toMatchObject({ code: "INVALID_PAYMENT" });
    expect(requestJupiterQuote).not.toHaveBeenCalled();
  });

  test("enforces the client's minimum received", async () => {
    await expect(
      submitStockOrder(
        user,
        {
          symbol: "AAPLx",
          side: "check-in",
          stablecoin: "USDC",
          amount: "10",
          minOutAmount: "111",
        },
        key,
      ),
    ).rejects.toMatchObject({ code: "PRICE_MOVED", status: 409 });
    expect(StockOrder.create).not.toHaveBeenCalled();
  });
});

describe("multiplier activation", () => {
  // 2027-01-15T08:00:00Z, an arbitrary activation instant.
  const activation = 1_800_000_000;
  const scaled = {
    multiplier: 1,
    newMultiplier: 1.1,
    newMultiplierEffectiveTimestamp: activation,
  };

  test("raw units stay constant while the displayed balance steps up when the pending multiplier activates", () => {
    const rawUnits = 10_000_000n; // 0.1 raw xStock, untouched by the corporate action

    const before = resolveScaledMultiplier(scaled, activation - 1);
    const after = resolveScaledMultiplier(scaled, activation);

    expect(before.multiplier).toBe(1);
    expect(before.pendingMultiplier).toBe(1.1);
    expect(before.effectiveAtMs).toBe(activation * 1000);

    // The pending multiplier is not applied one second early, and is applied exactly on time.
    expect(after.multiplier).toBe(1.1);
    expect(rawToDisplayUnits(rawUnits, multiplierPpm(before.multiplier as number))).toBe(
      10_000_000n,
    );
    expect(rawToDisplayUnits(rawUnits, multiplierPpm(after.multiplier as number))).toBe(
      11_000_000n,
    );
  });

  test("a pending multiplier without an activation time is never adopted", () => {
    const resolved = resolveScaledMultiplier(
      { multiplier: 1, newMultiplier: 1.2 },
      activation + 10_000_000,
    );
    expect(resolved.multiplier).toBe(1);
    expect(resolved.pendingMultiplier).toBe(1.2);
    expect(resolved.effectiveAtMs).toBeUndefined();
  });

  test("a mint without a scaled-UI config reports no multiplier", () => {
    expect(resolveScaledMultiplier(null, activation)).toEqual({});
    expect(resolveScaledMultiplier({ multiplier: 0 }, activation).multiplier).toBeUndefined();
  });
});

describe("stock gas handling", () => {
  test("refuses an order before quoting when the account cannot pay the fee and token-account rent", async () => {
    // 0.001 SOL is below the 0.01 SOL buffer kept for fees and ATA rent.
    (getSolanaBalanceUnits as jest.Mock).mockResolvedValue(1_000_000n);

    await expect(
      quoteStockOrder(user, {
        symbol: "AAPLx",
        side: "check-in",
        stablecoin: "USDC",
        amount: "10",
      }),
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_BALANCE",
      message: expect.stringContaining("0.01 SOL"),
    });
    // Nothing was routed, simulated or signed.
    expect(requestJupiterQuote).not.toHaveBeenCalled();
    expect(buildJupiterSwap).not.toHaveBeenCalled();
  });
});

describe("restricted-country list", () => {
  test("blocks every jurisdiction the issuer publishes", async () => {
    expect(PROHIBITED_COUNTRY_CODES).toEqual(expect.arrayContaining(["US", "IR", "KP", "SY"]));
    expect(NON_SERVICEABLE_COUNTRY_CODES.length).toBeGreaterThanOrEqual(20);
    const ipGeo = require('../src/stocks/ipGeo');
    ipGeo.assertStockRegionAllowed.mockImplementation((req: any) => {
      const code = (req?.headers?.['cf-ipcountry'] || '').toUpperCase();
      if (restrictedCountries().includes(code))
        throw new (require('../src/services/chainErrors').ChainPaymentError)(
          'GEO_RESTRICTED',
          'Tokenized stocks are not available in your jurisdiction.',
          403,
        );
      return '';
    });
    for (const country of [...PROHIBITED_COUNTRY_CODES, ...NON_SERVICEABLE_COUNTRY_CODES])
      await expect(
        assertStockEligible(user, { headers: { 'cf-ipcountry': country } }),
      ).rejects.toMatchObject({ code: 'GEO_RESTRICTED', status: 403 });
    // A jurisdiction outside the published list is not blocked by default.
    await expect(
      assertStockEligible(user, { headers: { 'cf-ipcountry': 'KE' } }),
    ).resolves.toBeTruthy();
  });

  test("an explicit configuration only tightens the generated list", async () => {
    process.env.STOCKS_RESTRICTED_COUNTRIES = "ke";
    try {
      expect(restrictedCountries()).toContain('KE');
      expect(restrictedCountries()).toContain('US');
      const ipGeo = require('../src/stocks/ipGeo');
      ipGeo.assertStockRegionAllowed.mockImplementation((req: any) => {
        const code = (req?.headers?.['cf-ipcountry'] || '').toUpperCase();
        if (restrictedCountries().includes(code))
          throw new (require('../src/services/chainErrors').ChainPaymentError)(
            'GEO_RESTRICTED',
            'Tokenized stocks are not available in your jurisdiction.',
            403,
          );
        return '';
      });
      await expect(
        assertStockEligible(user, { headers: { 'cf-ipcountry': 'KE' } }),
      ).rejects.toMatchObject({ code: 'GEO_RESTRICTED' });
      await expect(
        assertStockEligible(user, { headers: { 'cf-ipcountry': 'US' } }),
      ).rejects.toMatchObject({ code: 'GEO_RESTRICTED' });
    } finally {
      delete process.env.STOCKS_RESTRICTED_COUNTRIES;
    }
  });
});
