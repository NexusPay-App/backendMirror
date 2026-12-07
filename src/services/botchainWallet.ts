import { getContract, prepareContractCall, readContract } from 'thirdweb';
import { privateKeyToAccount } from './signingBoundary';
import { createUnsignedUserOp, signUserOp } from 'thirdweb/wallets/smart';
import { encodeFunctionData, parseAbi, type Hex } from 'viem';
import { getUserOperationHash } from 'viem/account-abstraction';
import { client } from './auth';
import { getBotConfig, type BotNetwork, type BotToken } from '../config/botchain';
import { LEGACY_ACCOUNT_FACTORY } from '../config/mainnetPayments';
import { ChainAccount } from '../models/chainAccount';
import { botRpc } from './botchainRpc';
import { parseAmount, formatAmount } from '../utils/amounts';
import { BotPaymentError } from './botchainErrors';

// Botchain accounts share the canonical NexusPay derivation: the same legacy
// factory, empty salt and owner key as arbitrum/base/ethereum, so one address
// works on every sendable chain.
const BOT_ACCOUNT_SALT = '0x';

export function botAccountOverrides(network: BotNetwork) {
  const n = getBotConfig(network);
  return {
    bundlerUrl: n.bundler,
    entrypointAddress: n.entryPoint,
  };
}
// The public BOT RPC drops the occasional connection (observed ETIMEDOUT bursts);
// these reads are idempotent, so one quick retry keeps a flaky response from
// surfacing as a user-visible failure. Writes never go through this helper.
async function withRpcRetry<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    await new Promise(resolve => setTimeout(resolve, 400));
    return operation();
  }
}
function legacyFactoryContract(network: BotNetwork) {
  return getContract({ client, chain: getBotConfig(network).chain, address: LEGACY_ACCOUNT_FACTORY });
}
// Factory getAddress(owner, salt) is deterministic per chain, so the derived
// address is cached for the process lifetime: balance and QR renders must not
// pay a flaky RPC round trip on every request.
const predictedAddressCache = new Map<string, string>();
async function predictBotAddress(network: BotNetwork, ownerAddress: string): Promise<string> {
  const cacheKey = `${network}:${ownerAddress.toLowerCase()}`;
  const cached = predictedAddressCache.get(cacheKey);
  if (cached) return cached;
  const predicted = await withRpcRetry(() => readContract({
    contract: legacyFactoryContract(network),
    method: 'function getAddress(address, bytes) view returns (address)',
    params: [ownerAddress as Hex, BOT_ACCOUNT_SALT],
  }));
  predictedAddressCache.set(cacheKey, predicted);
  return predicted;
}
export async function resolveBotAccount(owner: { _id: unknown; privateKey: string }, network: BotNetwork, ownerType: 'user' | 'business' | 'gift' = 'user') {
  const n = getBotConfig(network);
  if (!n.enabled) throw new Error('BOT network is not enabled');
  const identity = { ownerId: owner._id, ownerType, chainId: n.id };
  const stored = await ChainAccount.findOne(identity);
  const canonicalConfig = (record: { factory?: string; entryPoint?: string; salt?: string }) =>
    record.factory?.toLowerCase() === LEGACY_ACCOUNT_FACTORY.toLowerCase()
    && record.entryPoint?.toLowerCase() === n.entryPoint.toLowerCase()
    && record.salt === BOT_ACCOUNT_SALT;
  if (stored && canonicalConfig(stored)) {
    // Written (or adopted below) only after matching the factory derivation, and
    // the send path re-verifies before moving funds, so balance and QR reads
    // trust the stored canonical record instead of re-deriving over the flaky
    // public RPC on every call.
    return { address: stored.address, ownerAddress: stored.ownerAddress, factory: stored.factory, entryPoint: stored.entryPoint, salt: stored.salt, chainId: n.id, network, gasMode: 'self-funded' };
  }
  // Missing or pre-migration (BOT_FACTORY) record: derive the canonical
  // address from the owner key and adopt it in place.
  const admin = privateKeyToAccount({ client, privateKey: owner.privateKey });
  const address = await predictBotAddress(network, admin.address);
  let record = stored;
  if (!record) {
    try { record = await ChainAccount.create({ ...identity, address, ownerAddress: admin.address, factory: LEGACY_ACCOUNT_FACTORY, entryPoint: n.entryPoint, salt: BOT_ACCOUNT_SALT }); }
    catch (error: any) { if (error.code !== 11000) throw error; record = await ChainAccount.findOne(identity); }
  } else {
    record.address = address;
    record.ownerAddress = admin.address;
    record.factory = LEGACY_ACCOUNT_FACTORY;
    record.entryPoint = n.entryPoint;
    record.salt = BOT_ACCOUNT_SALT;
    await record.save();
  }
  if (!record || record.address.toLowerCase() !== address.toLowerCase() || !canonicalConfig(record)) throw new Error('Stored BOT account differs from configured account; migration required');
  return { address, ownerAddress: admin.address, factory: LEGACY_ACCOUNT_FACTORY, entryPoint: n.entryPoint, salt: BOT_ACCOUNT_SALT, chainId: n.id, network, gasMode: 'self-funded' };
}
const infraChecks = new Map<string, { at: number; promise: Promise<void> }>();

export async function assertBotInfrastructure(network: BotNetwork) {
  const cached = infraChecks.get(network);
  if (cached && Date.now() - cached.at < 60_000) {
    try {
      await cached.promise;
      return;
    } catch {
      infraChecks.delete(network);
    }
  }
  const promise = performBotInfrastructureCheck(network);
  infraChecks.set(network, { at: Date.now(), promise });
  try {
    await promise;
  } catch (error) {
    infraChecks.delete(network);
    throw error;
  }
}

async function performBotInfrastructureCheck(network: BotNetwork) {
  const n = getBotConfig(network);
  const [chainId, bundlerChain, entries, factoryCode, entryCode] = await Promise.all([
    botRpc<Hex>(n.rpc, 'eth_chainId'), botRpc<Hex>(n.bundler, 'eth_chainId'), botRpc<string[]>(n.bundler, 'eth_supportedEntryPoints'),
    botRpc<Hex>(n.rpc, 'eth_getCode', [LEGACY_ACCOUNT_FACTORY, 'latest']), botRpc<Hex>(n.rpc, 'eth_getCode', [n.entryPoint, 'latest']),
  ]);
  if (Number(chainId) !== n.id || Number(bundlerChain) !== n.id || !entries.some(e => e.toLowerCase() === n.entryPoint.toLowerCase()) || factoryCode === '0x' || entryCode === '0x') throw new Error('BOT infrastructure does not match configured chain/account contracts');
}
export async function getBotBalances(network: BotNetwork, address: string) {
  const n = getBotConfig(network);
  return Promise.all(Object.values(n.tokens).map(async token => {
    const units = token.address
      ? await withRpcRetry(() => readContract({ contract: getContract({ client, chain: n.chain, address: token.address! }), method: 'function balanceOf(address account) view returns (uint256)', params: [address] }))
      : BigInt(await withRpcRetry(() => botRpc<Hex>(n.rpc, 'eth_getBalance', [address, 'latest'])));
    return { ...token, balance: formatAmount(units, token.decimals), balanceUnits: units.toString() };
  }));
}
async function buildBotTransfer(network: BotNetwork, privateKey: string, sender: string, recipient: string, symbol: BotToken, amount: string) {
  const n = getBotConfig(network);
  if (!n.transfersEnabled) throw new Error('Transfers are not enabled on this BOT network');
  const token = n.tokens[symbol];
  if (!token) throw new Error('Unsupported BOT asset');
  const units = parseAmount(amount, token.decimals);
  const nativeBalance = BigInt(await botRpc<Hex>(n.rpc, 'eth_getBalance', [sender, 'latest']));
  if (!token.address && nativeBalance < units) throw new BotPaymentError('INSUFFICIENT_BALANCE', 'Your BOT balance is lower than the amount entered.');
  if (nativeBalance <= 0n) throw new BotPaymentError('INSUFFICIENT_GAS', 'Keep some native BOT in this wallet for the network fee. Fund your BOT address from Receive.');
  const contract = getContract({ client, chain: n.chain, address: sender });
  const overrides = botAccountOverrides(network);
  const factory = legacyFactoryContract(network);
  const admin = privateKeyToAccount({ client, privateKey });
  const predicted = await predictBotAddress(network, admin.address);
  if (predicted.toLowerCase() !== sender.toLowerCase()) throw new Error('BOT sender does not match signing account');
  if (token.address) {
    const asset = getContract({ client, chain: n.chain, address: token.address });
    const [actualDecimals, balance] = await Promise.all([
      readContract({ contract: asset, method: 'function decimals() view returns (uint8)' }),
      readContract({ contract: asset, method: 'function balanceOf(address account) view returns (uint256)', params: [sender] }),
    ]);
    if (actualDecimals !== token.decimals) throw new Error('BOT token metadata changed');
    if (balance < units) throw new BotPaymentError('INSUFFICIENT_BALANCE', `Your ${symbol} balance on ${n.name} is lower than the amount entered.`);
  }
  const data = token.address ? encodeFunctionData({ abi: parseAbi(['function transfer(address to, uint256 amount) returns (bool)']), functionName: 'transfer', args: [recipient as Hex, units] }) : '0x';
  const fees = await botRpc<{ maxFeePerGas: Hex; maxPriorityFeePerGas: Hex }>(n.bundler, 'skandha_getGasPrice');
  const transaction = prepareContractCall({ contract, method: 'function execute(address dest, uint256 value, bytes func)', params: [token.address || recipient, token.address ? 0n : units, data], maxFeePerGas: BigInt(fees.maxFeePerGas), maxPriorityFeePerGas: BigInt(fees.maxPriorityFeePerGas) });
  const unsigned = await createUnsignedUserOp({ transaction, factoryContract: factory, accountContract: contract, adminAddress: admin.address, sponsorGas: false, waitForDeployment: false, overrides });
  // Non-deploying ops: thirdweb estimates are tight for validateUserOp (AA26)
  // and bundleUserOp ships an empty factoryData that skandha rejects. Sign a
  // 3× verificationGasLimit and submit a clean payload ourselves.
  const initCode = (unsigned as { initCode?: string }).initCode;
  const isDeploy = Boolean((unsigned as { factory?: unknown }).factory) || (typeof initCode === 'string' && initCode !== '0x');
  // Botchain's node clamps eth_estimateGas to relayer_balance/maxFee, and at the
  // chain's hard 20 gwei tip floor (skandha markup ~20.1 gwei) that ceiling sits
  // near 0.01–0.02 BOT of gas — bundles above it die as AA95 inside validateBundle.
  // Probe-measured limits: 400k is the smallest verificationGasLimit the legacy
  // factory deploy still accepts (AA40/AA13 below), and 150k covers the
  // non-deploy validateUserOp (raw thirdweb ≈68k; clean down to 125k in probes).
  const VERIFICATION_GAS_CAP_DEPLOY = 400_000n;
  const VERIFICATION_GAS_CAP_SEND = 150_000n;
  const verificationGasLimitRaw = BigInt(unsigned.verificationGasLimit as bigint | string) * (isDeploy ? 1n : 3n);
  const verificationGasCap = isDeploy ? VERIFICATION_GAS_CAP_DEPLOY : VERIFICATION_GAS_CAP_SEND;
  const verificationGasLimit = verificationGasLimitRaw > verificationGasCap ? verificationGasCap : verificationGasLimitRaw;
  const unsignedWithHeadroom = { ...unsigned, verificationGasLimit };
  const maxGasCost = (BigInt(unsigned.callGasLimit) + verificationGasLimit + BigInt(unsigned.preVerificationGas)) * BigInt(unsigned.maxFeePerGas);
  const deposit = await readContract({ contract: getContract({ client, chain: n.chain, address: n.entryPoint }), method: 'function balanceOf(address account) view returns (uint256)', params: [sender] });
  return { n, admin, unsignedWithHeadroom, maxGasCost, deposit, nativeBalance, units, token };
}

export async function prepareBotTransfer(network: BotNetwork, privateKey: string, sender: string, recipient: string, symbol: BotToken, amount: string, approvedMaxFee?: string) {
  await assertBotInfrastructure(network);
  const { n, admin, unsignedWithHeadroom, maxGasCost, deposit, nativeBalance, units, token } = await buildBotTransfer(network, privateKey, sender, recipient, symbol, amount);
  if (approvedMaxFee !== undefined && maxGasCost > parseAmount(approvedMaxFee, 18)) throw new BotPaymentError('FEE_CHANGED', 'Network fee changed. Refresh the estimate and review again.', 409);
  const requiredFromWallet = (maxGasCost > deposit ? maxGasCost - deposit : 0n) + (token.address ? 0n : units);
  if (nativeBalance < requiredFromWallet) throw new BotPaymentError('INSUFFICIENT_GAS', `Keep at least ${formatAmount(requiredFromWallet, 18)} BOT in this wallet to cover this payment and its maximum network fee.`);
  const signed = await signUserOp({ client, chain: n.chain, entrypointAddress: n.entryPoint, adminAccount: admin, userOp: unsignedWithHeadroom });
  const hexQuantity = (value: bigint | string | number) => `0x${BigInt(value).toString(16)}`;
  let userOpHash: string;
  let wireOp: Record<string, unknown>;
  if (n.entryPointVersion === '0.6') {
    if (!('initCode' in signed)) throw new Error('Expected an EntryPoint v0.6 operation');
    const op = signed as unknown as {
      sender: string; nonce: bigint | string; initCode?: string; callData: string;
      callGasLimit: bigint | string; verificationGasLimit: bigint | string; preVerificationGas: bigint | string;
      maxFeePerGas: bigint | string; maxPriorityFeePerGas: bigint | string; paymasterAndData?: string; signature: string;
    };
    userOpHash = getUserOperationHash({
      chainId: n.id,
      entryPointAddress: n.entryPoint,
      entryPointVersion: '0.6',
      userOperation: {
        sender: op.sender as Hex,
        nonce: BigInt(op.nonce),
        initCode: (op.initCode ?? '0x') as Hex,
        callData: op.callData as Hex,
        callGasLimit: BigInt(op.callGasLimit),
        verificationGasLimit: BigInt(op.verificationGasLimit),
        preVerificationGas: BigInt(op.preVerificationGas),
        maxFeePerGas: BigInt(op.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(op.maxPriorityFeePerGas),
        paymasterAndData: (op.paymasterAndData ?? '0x') as Hex,
        signature: op.signature as Hex,
      },
    });
    wireOp = {
      sender: op.sender,
      nonce: hexQuantity(op.nonce),
      initCode: op.initCode ?? '0x',
      callData: op.callData,
      callGasLimit: hexQuantity(op.callGasLimit),
      verificationGasLimit: hexQuantity(op.verificationGasLimit),
      preVerificationGas: hexQuantity(op.preVerificationGas),
      maxFeePerGas: hexQuantity(op.maxFeePerGas),
      maxPriorityFeePerGas: hexQuantity(op.maxPriorityFeePerGas),
      paymasterAndData: op.paymasterAndData ?? '0x',
      signature: op.signature,
    };
  } else {
    if (!('factoryData' in signed)) throw new Error('Expected an EntryPoint v0.7 operation');
    userOpHash = getUserOperationHash({
      chainId: n.id,
      entryPointAddress: n.entryPoint,
      entryPointVersion: '0.7',
      userOperation: { ...signed, sender: signed.sender as Hex, factory: signed.factory as Hex | undefined, paymaster: signed.paymaster as Hex | undefined },
    });
    wireOp = {
      sender: signed.sender,
      nonce: hexQuantity(signed.nonce as bigint | string),
      callData: signed.callData,
      callGasLimit: hexQuantity(signed.callGasLimit as bigint | string),
      verificationGasLimit: hexQuantity(signed.verificationGasLimit as bigint | string),
      preVerificationGas: hexQuantity(signed.preVerificationGas as bigint | string),
      maxFeePerGas: hexQuantity(signed.maxFeePerGas as bigint | string),
      maxPriorityFeePerGas: hexQuantity(signed.maxPriorityFeePerGas as bigint | string),
      paymasterVerificationGasLimit: hexQuantity((signed as { paymasterVerificationGasLimit?: bigint | string }).paymasterVerificationGasLimit ?? 0n),
      paymasterPostOpGasLimit: hexQuantity((signed as { paymasterPostOpGasLimit?: bigint | string }).paymasterPostOpGasLimit ?? 0n),
      signature: signed.signature,
    };
    // Only attach factory/init fields when the account is still undeployed.
    if (signed.factory) {
      wireOp.factory = signed.factory;
      wireOp.factoryData = signed.factoryData;
    }
    if (signed.paymaster) {
      wireOp.paymaster = signed.paymaster;
      wireOp.paymasterData = (signed as { paymasterData?: string }).paymasterData;
    }
  }
  return {
    userOpHash,
    submit: async () => botRpc<Hex>(n.bundler, 'eth_sendUserOperation', [wireOp, n.entryPoint]),
  };
}

export async function quoteMaxBotTransfer(network: BotNetwork, privateKey: string, sender: string, recipient: string) {
  await assertBotInfrastructure(network);
  let amount = '0.000000000000000001';
  let reserved = 0n;
  for (let attempt = 0; attempt < 4; attempt++) {
    const quote = await buildBotTransfer(network, privateKey, sender, recipient, 'BOT', amount);
    const fee = (quote.maxGasCost * 120n + 99n) / 100n;
    const required = fee > quote.deposit ? fee - quote.deposit : 0n;
    reserved = required > reserved ? required : reserved;
    if (quote.nativeBalance <= reserved) throw new BotPaymentError('INSUFFICIENT_GAS', 'Your BOT balance is too low to cover the network fee.');
    const next = formatAmount(quote.nativeBalance - reserved, 18);
    if (next === amount) return { amount, gasReserve: formatAmount(reserved, 18), balance: formatAmount(quote.nativeBalance, 18), recipient };
    amount = next;
  }
  throw new BotPaymentError('INSUFFICIENT_GAS', 'Network fees are changing. Try Max again in a moment.');
}

export async function quoteBotTransfer(network: BotNetwork, privateKey: string, sender: string, recipient: string, symbol: BotToken, amount: string) {
  await assertBotInfrastructure(network);
  const { maxGasCost, deposit, nativeBalance, units, token } = await buildBotTransfer(network, privateKey, sender, recipient, symbol, amount);
  const walletFee = maxGasCost > deposit ? maxGasCost - deposit : 0n;
  const total = walletFee + (token.address ? 0n : units);
  if (nativeBalance < total) throw new BotPaymentError('INSUFFICIENT_GAS', `Keep at least ${formatAmount(total, 18)} BOT in your wallet for this payment and its fee.`);
  return { recipient, amount, tokenSymbol: symbol, feeCurrency: 'BOT', maxNetworkFee: formatAmount(maxGasCost, 18), walletFee: formatAmount(walletFee, 18), totalBotDebit: formatAmount(total, 18), expiresAt: new Date(Date.now() + 60_000).toISOString() };
}
