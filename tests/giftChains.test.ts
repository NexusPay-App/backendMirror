jest.mock("../src/config/botchain", () => ({
  getBotConfig: jest.fn(),
  isBotNetwork: jest.fn(() => true),
  botCapabilities: jest.fn(() => []),
}));
jest.mock("../src/config/mainnetPayments", () => {
  const actual = jest.requireActual("../src/config/mainnetPayments");
  return { ...actual, isUserFundedNetwork: jest.fn() };
});
jest.mock("../src/config/tokens", () => {
  const actual = jest.requireActual("../src/config/tokens");
  return { ...actual, getTokenConfig: jest.fn() };
});
jest.mock("../src/config/ton", () => {
  const actual = jest.requireActual("../src/config/ton");
  return { ...actual, getTonConfig: jest.fn() };
});
jest.mock("../src/config/solana", () => {
  const actual = jest.requireActual("../src/config/solana");
  return { ...actual, getSolanaConfig: jest.fn() };
});
jest.mock("../src/config/stellar", () => {
  const actual = jest.requireActual("../src/config/stellar");
  return { ...actual, getStellarConfig: jest.fn() };
});

import { getBotConfig } from "../src/config/botchain";
import { isUserFundedNetwork } from "../src/config/mainnetPayments";
import { getTokenConfig } from "../src/config/tokens";
import { getTonConfig } from "../src/config/ton";
import { getSolanaConfig } from "../src/config/solana";
import { getStellarConfig } from "../src/config/stellar";
import { GiftError } from "../src/services/giftBotEngine";
import { botchainAdapter } from "../src/services/giftChains/botchain";
import { getGiftAdapter, giftableNetworks } from "../src/services/giftChains/registry";

const botConfig = {
  enabled: true,
  transfersEnabled: true,
  name: "BOT Chain",
  tokens: { USDT: { symbol: "USDT", decimals: 6, address: "0xusdt" } },
};

function configureNetworks() {
  (getBotConfig as jest.Mock).mockImplementation((network: string) => {
    if (network === "botchain") return botConfig;
    throw new Error("testnet keys are not configured");
  });
  (isUserFundedNetwork as jest.Mock).mockImplementation(
    (network: string) => network === "base" || network === "arc",
  );
  (getTokenConfig as jest.Mock).mockImplementation((chain: string, symbol: string) => {
    if (chain === "base" && (symbol === "USDT" || symbol === "USDC"))
      return { symbol, decimals: 6, address: "0xtoken" };
    if (chain === "arc" && symbol === "USDC")
      return { symbol, decimals: 6, address: "0xtoken" };
    return null;
  });
  (getTonConfig as jest.Mock).mockImplementation((key: string) => {
    if (key !== "mainnet") throw new Error("testnet not configured");
    return { enabled: true, transfersEnabled: true, name: "TON", maxSendUnits: 10_000_000_000n };
  });
  (getSolanaConfig as jest.Mock).mockImplementation((key: string) => {
    if (key !== "mainnet") throw new Error("testnet not configured");
    return { enabled: true, transfersEnabled: true, name: "Solana", minSendUnits: 1n };
  });
  (getStellarConfig as jest.Mock).mockImplementation((key: string) => {
    if (key !== "mainnet") throw new Error("testnet not configured");
    return { enabled: true, transfersEnabled: true, name: "Stellar" };
  });
}

beforeEach(() => {
  configureNetworks();
});

describe("giftableNetworks", () => {
  test("lists gate-passing networks with stable-first token order", async () => {
    const list = await giftableNetworks();
    const byNetwork = Object.fromEntries(list.map((item) => [item.network, item]));

    expect(Object.keys(byNetwork)).toEqual([
      "botchain",
      "base",
      "arc",
      "ton",
      "solana",
      "stellar",
    ]);

    expect(byNetwork.botchain.family).toBe("botchain");
    expect(byNetwork.botchain.tokens).toEqual([
      { symbol: "USDT", decimals: 6, default: true },
    ]);

    expect(byNetwork.base.family).toBe("evm");
    expect(byNetwork.base.tokens.map((token) => token.symbol)).toEqual([
      "USDT",
      "USDC",
      "ETH",
    ]);
    expect(byNetwork.base.tokens[0].default).toBe(true);
    expect(byNetwork.base.tokens[1].default).toBeUndefined();

    expect(byNetwork.arc.tokens.map((token) => token.symbol)).toEqual(["USDC"]);
    expect(byNetwork.arc.tokens[0].default).toBe(true);

    expect(byNetwork.ton.tokens).toEqual([{ symbol: "TON", decimals: 9, default: true }]);
    expect(byNetwork.solana.tokens.map((token) => token.symbol)).toEqual([
      "USDC",
      "USDT",
      "SOL",
    ]);
    expect(byNetwork.stellar.tokens).toEqual([
      { symbol: "XLM", decimals: 7, default: true },
    ]);

    for (const descriptor of list) {
      expect(descriptor.enabled).toBe(true);
      expect(typeof descriptor.label).toBe("string");
      expect(descriptor.label.length).toBeGreaterThan(0);
    }
  });

  test("drops networks whose transfer gate is closed", async () => {
    (getBotConfig as jest.Mock).mockImplementation(() => ({
      ...botConfig,
      transfersEnabled: false,
    }));
    (isUserFundedNetwork as jest.Mock).mockReturnValue(false);
    (getTonConfig as jest.Mock).mockImplementation(() => ({
      enabled: true,
      transfersEnabled: false,
      name: "TON",
    }));
    (getSolanaConfig as jest.Mock).mockImplementation(() => ({
      enabled: true,
      transfersEnabled: false,
      name: "Solana",
    }));
    (getStellarConfig as jest.Mock).mockImplementation(() => ({
      enabled: false,
      transfersEnabled: false,
      name: "Stellar",
    }));

    await expect(giftableNetworks()).resolves.toEqual([]);
  });
});

describe("getGiftAdapter", () => {
  test("routes each supported network to its family adapter", async () => {
    expect((await getGiftAdapter("botchain")).family).toBe("botchain");
    expect((await getGiftAdapter("botchain-testnet")).family).toBe("botchain");
    expect((await getGiftAdapter("base")).family).toBe("evm");
    expect((await getGiftAdapter("ton")).family).toBe("ton");
    expect((await getGiftAdapter("solana")).family).toBe("solana");
    expect((await getGiftAdapter("stellar")).family).toBe("stellar");
  });

  test("rejects unknown networks with a typed 400", async () => {
    await expect(getGiftAdapter("dogecoin")).rejects.toMatchObject({
      code: "GIFT_NETWORK_UNAVAILABLE",
      status: 400,
    });
  });
});

describe("botchain adapter", () => {
  const savedFloat = process.env.GIFT_BOT_GAS_FLOAT;

  beforeEach(() => {
    delete process.env.GIFT_BOT_GAS_FLOAT;
  });

  afterAll(() => {
    if (savedFloat === undefined) delete process.env.GIFT_BOT_GAS_FLOAT;
    else process.env.GIFT_BOT_GAS_FLOAT = savedFloat;
  });

  test("resolveAsset serves USDT only with a 0.02 BOT float", async () => {
    const adapter = botchainAdapter("botchain");
    const asset = await adapter.resolveAsset();
    expect(asset.tokenSymbol).toBe("USDT");
    expect(asset.tokenDecimals).toBe(6);
    expect(asset.gasFloatUnits).toBe("20000000000000000");
    expect(asset.minAmountUnits).toBe(0n);
    await expect(adapter.resolveAsset("USDC")).rejects.toMatchObject({
      code: "GIFT_TOKEN_UNAVAILABLE",
      status: 400,
    });
  });

  test("assertAvailable maps a closed transfer gate to a 503", async () => {
    (getBotConfig as jest.Mock).mockReturnValue({
      ...botConfig,
      transfersEnabled: false,
    });
    const adapter = botchainAdapter("botchain");
    try {
      adapter.assertAvailable();
      throw new Error("expected assertAvailable to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(GiftError);
      expect(error).toMatchObject({ code: "GIFT_NETWORK_UNAVAILABLE", status: 503 });
    }
  });

  test("validateClaimAddress normalizes checksums and rejects junk", async () => {
    const adapter = botchainAdapter("botchain");
    expect(
      adapter.validateClaimAddress("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    ).toBe("0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa");
    expect(() => adapter.validateClaimAddress("not-an-address")).toThrow(GiftError);
    try {
      adapter.validateClaimAddress("not-an-address");
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_DESTINATION" });
    }
  });

  test("isRetryableSubmitError only flags idempotency races", async () => {
    const adapter = botchainAdapter("botchain");
    expect(adapter.isRetryableSubmitError(new Error("Idempotency-Key already used"))).toBe(true);
    expect(adapter.isRetryableSubmitError(new Error("insufficient balance"))).toBe(false);
  });
});
