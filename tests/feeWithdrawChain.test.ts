jest.mock("../src/services/wallet", () => ({
  getWalletBalance: jest.fn(),
  transferTokens: jest.fn(),
}));
jest.mock("../src/services/platformWallet", () => ({
  withdrawFeesToMainWallet: jest.fn(),
  sendFromPlatformWallet: jest.fn(),
  getPlatformWalletBalance: jest.fn(),
  getPlatformWalletStatus: jest.fn(),
  initializePlatformWallets: jest.fn(),
  sendTokenFromUser: jest.fn(),
  getWalletBalance: jest.fn(),
  collectTransactionFee: jest.fn(),
  queueTransaction: jest.fn(),
  processTransactionQueue: jest.fn(),
}));
jest.mock("../src/models/models", () => ({
  User: { findById: jest.fn(), countDocuments: jest.fn(), find: jest.fn() },
}));
jest.mock("../src/models/user", () => ({ User: { findById: jest.fn() } }));
jest.mock("../src/models/businessModel", () => ({}));
jest.mock("../src/models/escrow", () => ({
  Escrow: Object.assign(jest.fn(), { findOne: jest.fn() }),
}));
jest.mock("../src/models/escrowModel", () => ({
  Escrow: Object.assign(
    jest.fn().mockImplementation((input: any) => ({
      ...input,
      save: jest.fn().mockResolvedValue(undefined),
    })),
    { find: jest.fn(), findOne: jest.fn(), countDocuments: jest.fn() },
  ),
}));
jest.mock("../src/services/mpesa", () => ({
  initiateB2C: jest.fn(),
  initiateSTKPush: jest.fn(),
  initiateB2BPaybill: jest.fn(),
  initiateB2BBuyGoods: jest.fn(),
}));
jest.mock("../src/services/token", () => ({ sendToken: jest.fn() }));
jest.mock("thirdweb", () => ({
  defineChain: jest.fn(),
  getContract: jest.fn(),
  sendTransaction: jest.fn(),
  prepareTransaction: jest.fn(),
}));
jest.mock("thirdweb/extensions/erc20", () => ({
  balanceOf: jest.fn(),
  transfer: jest.fn(),
}));
jest.mock("thirdweb/wallets", () => ({ smartWallet: jest.fn() }));
jest.mock("../src/services/auth", () => ({ client: { clientId: "fixture" } }));
jest.mock("../src/services/transactionLogger", () => ({
  recordTransaction: jest.fn(),
  TransactionType: {},
}));
jest.mock("../src/services/reconciliation", () => ({
  logTransactionForReconciliation: jest.fn(),
}));
jest.mock("../src/services/transactionMonitor", () => ({
  transactionMonitor: { recordTransaction: jest.fn() },
}));
jest.mock("../src/services/redis", () => ({ getRedisClient: jest.fn() }));
jest.mock("../src/config/logger", () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));
jest.mock("../src/services/mpesaUtils", () => ({
  generateTimestamp: jest.fn(),
  getMpesaAccessToken: jest.fn(),
}));
jest.mock("../src/services/rates", () => ({
  getConversionRateWithCaching: jest.fn().mockResolvedValue(100),
}));
jest.mock("../src/services/smsService", () => ({
  SMSService: { sendSecurityAlert: jest.fn() },
}));

import { withdrawFeesToMainWallet as adminWithdrawFees } from "../src/controllers/adminController";
import { withdrawFeesToMainWallet as mpesaWithdrawFees } from "../src/controllers/mpesaController";
import {
  withdrawFees as platformWithdrawFees,
  transferFees as platformTransferFees,
} from "../src/controllers/platformWalletController";
import { transferTokens, getWalletBalance } from "../src/services/wallet";
import {
  withdrawFeesToMainWallet as serviceWithdrawFees,
  sendFromPlatformWallet,
} from "../src/services/platformWallet";

const MAIN_ADDRESS = "0x00000000000000000000000000000000000000aa";
const FEES_ADDRESS = "0x00000000000000000000000000000000000000bb";

function response() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

beforeEach(() => {
  process.env.DEV_PLATFORM_WALLET_ADDRESS = MAIN_ADDRESS;
  process.env.FEES_WALLET_ADDRESS = FEES_ADDRESS;
  process.env.DEV_PLATFORM_WALLET_PRIVATE_KEY = "fixture-platform-key";
  process.env.FEES_WALLET_PRIVATE_KEY = "fixture-fees-key";

  (getWalletBalance as jest.Mock).mockResolvedValue(12.5);
  (transferTokens as jest.Mock).mockResolvedValue({ transactionHash: "0xfees" });
  (serviceWithdrawFees as jest.Mock).mockResolvedValue({ transactionHash: "0xfees" });
  (sendFromPlatformWallet as jest.Mock).mockResolvedValue({ transactionHash: "0xfees" });
});

describe("admin fee withdrawal", () => {
  test("defaults to base and reads the balance on the same chain it transfers on", async () => {
    const res = response();
    await adminWithdrawFees({ body: {} } as any, res);

    expect(getWalletBalance).toHaveBeenCalledWith(FEES_ADDRESS, "base");
    expect(transferTokens).toHaveBeenCalledWith(
      "fixture-fees-key",
      MAIN_ADDRESS,
      12.5,
      "base",
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ chain: "base", amount: 12.5 }),
      }),
    );
  });

  test("accepts chainName and chain, resolving them identically", async () => {
    const viaName = response();
    await adminWithdrawFees({ body: { chainName: "ethereum" } } as any, viaName);

    const viaKey = response();
    await adminWithdrawFees({ body: { chain: "arbitrum" } } as any, viaKey);

    expect(transferTokens).toHaveBeenNthCalledWith(
      1,
      "fixture-fees-key",
      MAIN_ADDRESS,
      12.5,
      "ethereum",
    );
    expect(transferTokens).toHaveBeenNthCalledWith(
      2,
      "fixture-fees-key",
      MAIN_ADDRESS,
      12.5,
      "arbitrum",
    );
    expect(getWalletBalance).toHaveBeenNthCalledWith(1, FEES_ADDRESS, "ethereum");
  });

  test.each(["celo", "polygon", "not-a-chain"])(
    "rejects dormant chain %s before reading a balance or transferring",
    async (chain) => {
      const res = response();
      await adminWithdrawFees({ body: { chain } } as any, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.objectContaining({ code: "INVALID_CHAIN" }),
        }),
      );
      expect(getWalletBalance).not.toHaveBeenCalled();
      expect(transferTokens).not.toHaveBeenCalled();
    },
  );
});

describe("mpesa fee withdrawal", () => {
  const admin = { user: { role: "admin" } };

  test("defaults to base instead of celo", async () => {
    const res = response();
    await mpesaWithdrawFees({ ...admin, body: {} } as any, res, jest.fn());

    expect(serviceWithdrawFees).toHaveBeenCalledWith(null, "base");
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ chain: "base" }),
      }),
    );
  });

  test("honours chainName and chain for active chains", async () => {
    await mpesaWithdrawFees(
      { ...admin, body: { chainName: "arbitrum" } } as any,
      response(),
      jest.fn(),
    );
    await mpesaWithdrawFees(
      { ...admin, body: { chain: "ethereum", amount: "4" } } as any,
      response(),
      jest.fn(),
    );

    expect(serviceWithdrawFees).toHaveBeenNthCalledWith(1, null, "arbitrum");
    expect(serviceWithdrawFees).toHaveBeenNthCalledWith(2, 4, "ethereum");
  });

  test("rejects a dormant chain before calling the withdraw service", async () => {
    const res = response();
    await mpesaWithdrawFees(
      { ...admin, body: { chain: "celo" } } as any,
      res,
      jest.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({ code: "INVALID_CHAIN" }),
      }),
    );
    expect(serviceWithdrawFees).not.toHaveBeenCalled();
  });
});

describe("platform wallet fee routes", () => {
  const body = {
    token: "USDC",
    amount: 5,
    toAddress: MAIN_ADDRESS,
    primaryKey: "fixture-primary-signature",
    secondaryKey: "fixture-secondary-signature",
  };

  test("withdrawFees defaults to the shared fee chain", async () => {
    const res = response();
    await platformWithdrawFees({ body } as any, res);

    expect(sendFromPlatformWallet).toHaveBeenCalledWith(
      5,
      MAIN_ADDRESS,
      "fixture-primary-signature",
      "fixture-secondary-signature",
      "base",
      "USDC",
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ chain: "base" }),
      }),
    );
  });

  test("transferFees applies the same chain rule", async () => {
    await platformTransferFees(
      { body: { ...body, chainName: "arbitrum" } } as any,
      response(),
    );
    expect(sendFromPlatformWallet).toHaveBeenCalledWith(
      5,
      MAIN_ADDRESS,
      "fixture-primary-signature",
      "fixture-secondary-signature",
      "arbitrum",
      "USDC",
    );
  });

  test("both routes reject celo before touching the platform wallet", async () => {
    for (const handler of [platformWithdrawFees, platformTransferFees]) {
      const res = response();
      await handler({ body: { ...body, chain: "celo" } } as any, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.objectContaining({ code: "INVALID_CHAIN" }),
        }),
      );
    }
    expect(sendFromPlatformWallet).not.toHaveBeenCalled();
  });
});

describe("platform wallet service boundary", () => {
  test("rejects a dormant chain before wallet init or any RPC", async () => {
    const actual = jest.requireActual("../src/services/platformWallet") as typeof import("../src/services/platformWallet");

    await expect(actual.withdrawFeesToMainWallet(null, "celo")).rejects.toMatchObject({
      name: "InvalidFeeChainError",
      code: "INVALID_CHAIN",
    });
  });
});
