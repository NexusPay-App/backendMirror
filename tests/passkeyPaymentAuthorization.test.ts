import {
  createPaymentApprovalOptions,
  verifyPaymentApproval,
} from "../src/services/passkeyPaymentAuthorization";
import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import { getAddress } from "ethers";

const mockChallenge = {
  create: jest.fn(),
  findOne: jest.fn(),
  findOneAndDelete: jest.fn(),
};
const mockCredential = {
  find: jest.fn(),
  findOne: jest.fn(),
  updateOne: jest.fn(),
};
jest.mock("../src/models/security", () => ({
  securityStore: jest.fn(async () => ({
    Challenge: mockChallenge,
    Credential: mockCredential,
  })),
}));
jest.mock("../src/services/securityAudit", () => ({
  auditEvent: jest.fn(async () => undefined),
}));
jest.mock("../src/services/botchainWallet", () => ({
  resolveBotAccount: jest.fn(),
}));
jest.mock("../src/services/botchainTransfers", () => ({
  resolveBotRecipient: jest.fn(),
}));
jest.mock("@simplewebauthn/server", () => ({
  ...jest.requireActual("@simplewebauthn/server"),
  verifyAuthenticationResponse: jest.fn(),
}));

const user = {
  _id: "user-1",
  walletAddress: "0x1111111111111111111111111111111111111111",
};
const recipient = "0x2222222222222222222222222222222222222222";
const terms = {
  kind: "send",
  chain: "base",
  senderAddress: user.walletAddress,
  recipientIdentifier: recipient,
  tokenSymbol: "USDC",
  amount: "1",
};

async function approve(kind: "send" | "merchant" = "send") {
  mockCredential.find.mockReturnValue({
    lean: async () => [{ _id: "cred-1", transports: [] }],
  });
  mockChallenge.create.mockImplementation(async (document) => document);
  const { options } = await createPaymentApprovalOptions(
    user,
    { _id: "session-1" },
    terms,
  );
  const calls = mockChallenge.create.mock.calls;
  const stored = calls[calls.length - 1][0];
  const req = {
    user,
    authSession: { _id: "session-1" },
    body: {
      ...terms,
      passkeyApproval: {
        challengeId: stored._id,
        response: { id: "cred-1" },
      },
    },
  };
  mockChallenge.findOne.mockReturnValue({ lean: async () => stored });
  mockChallenge.findOneAndDelete.mockReturnValue({ lean: async () => stored });
  mockCredential.findOne.mockResolvedValue({
    _id: "cred-1",
    publicKey: Buffer.from([1, 2, 3]),
    counter: 0,
    transports: [],
  });
  mockCredential.updateOne.mockResolvedValue({ matchedCount: 1 });
  return { options, stored, req, kind };
}

test("persists the challenge the authenticator is asked to sign", async () => {
  const { options, stored } = await approve();
  expect(options.challenge).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  expect(stored.challenge).toBe(options.challenge);
});

test("verifies against the stored challenge and returns the approved recipient", async () => {
  const { options, req, kind } = await approve();
  (verifyAuthenticationResponse as jest.Mock).mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter: 1 },
  });
  const result = await verifyPaymentApproval(req as any, kind, "base");
  expect((verifyAuthenticationResponse as jest.Mock).mock.calls[0][0]).toEqual(
    expect.objectContaining({ expectedChallenge: options.challenge }),
  );
  expect(result).toEqual({ recipientAddress: getAddress(recipient) });
});

test("a rejected assertion returns no approval instead of throwing", async () => {
  const { req, kind } = await approve();
  (verifyAuthenticationResponse as jest.Mock).mockRejectedValue(
    new Error("Unexpected authentication response challenge"),
  );
  await expect(verifyPaymentApproval(req as any, kind, "base")).resolves.toBe(
    null,
  );
});
