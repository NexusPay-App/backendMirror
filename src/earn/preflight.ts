import mongoose from 'mongoose';
import { erc20Abi, parseAbi, type Address } from 'viem';
import { EarnControl } from '../models/earnControl';
import { EarnLedgerEntry } from '../models/earnLedger';
import { User } from '../models/models';
import { earnAdapters } from './adapters';
import { registerEarnAdapters } from './adapters/index';
import { chainProtocolEnablement, CANARY_AMOUNT_CAP_USD } from './enablement';
import { earnEnvironmentIssues, chainRpcVar, chainBundlerVar } from './environment';
import { evmClient, isEvmChain, stablecoinAddress, stablecoinDecimals } from './evm';
import { checkGasCoverage, formatWei, gasShortMessage } from './gas';
import { VERIFIED_VAULTS, type VaultRegistryEntry } from './vaultRegistry';
import type { EarnChain, EarnProtocol, PreparedTransaction } from './types';

/**
 * Read-only go-live preflight.
 *
 * Every check talks to a real service: chain RPCs, protocol APIs, MongoDB. The
 * command never signs or broadcasts. A red check keeps the canary closed.
 */

export type CheckState = 'pass' | 'fail';

export interface PreflightCheck {
  group: string;
  name: string;
  state: CheckState;
  detail: string;
}

export interface PreflightReport {
  ok: boolean;
  startedAt: string;
  finishedAt: string;
  checks: PreflightCheck[];
}

export interface PreflightOptions {
  chains?: readonly EarnChain[];
  protocols?: readonly EarnProtocol[];
  now?: Date;
}

const EXPECTED_CHAIN_ID: Partial<Record<EarnChain, number>> = {
  ethereum: 1,
  base: 8453,
  arbitrum: 42161,
  arc: 5042,
};

const poolAbi = parseAbi([
  'function getReserveData(address asset) view returns ((uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))',
]);

const vaultAbi = parseAbi(['function asset() view returns (address)']);

function push(checks: PreflightCheck[], group: string, name: string, ok: boolean, detail: string) {
  checks.push({ group, name, state: ok ? 'pass' : 'fail', detail });
}

function entriesFor(options: PreflightOptions): VaultRegistryEntry[] {
  return VERIFIED_VAULTS.filter(
    entry =>
      (!options.chains || options.chains.includes(entry.chain)) &&
      (!options.protocols || options.protocols.includes(entry.protocol)),
  );
}

async function canaryUser(): Promise<{ userId: string; walletAddress?: string; privateKey?: string } | null> {
  const id = process.env.EARN_CANARY_USER_ID?.trim();
  if (!id) return null;
  if (!mongoose.isValidObjectId(id)) return null;
  if (mongoose.connection.readyState !== 1) return null;
  const user = await User.findById(id).select('+privateKey walletAddress').lean<{
    _id: unknown;
    walletAddress?: string;
    privateKey?: string;
  }>();
  if (!user) return null;
  return { userId: String(user._id), walletAddress: user.walletAddress, privateKey: user.privateKey };
}

/** EVM: code, token metadata and the vault→asset relationship. */
async function checkEvmVault(
  checks: PreflightCheck[],
  entry: VaultRegistryEntry,
): Promise<void> {
  const group = `vault:${entry.id}`;
  try {
    const client = evmClient(entry.chain);
    const code = await client.getBytecode({ address: entry.vaultAddress as Address });
    push(checks, group, 'contract code', Boolean(code && code !== '0x'), entry.vaultAddress);
    if (!code || code === '0x') return;

    const asset = stablecoinAddress(entry.chain, entry.asset);
    const assetCode = await client.getBytecode({ address: asset });
    push(
      checks,
      group,
      `${entry.asset} token deployed`,
      Boolean(assetCode && assetCode !== '0x'),
      asset,
    );

    if (entry.protocol === 'morpho' || entry.protocol === 'arc-erc4626') {
      const onChainAsset = (await client.readContract({
        address: entry.vaultAddress as Address,
        abi: vaultAbi,
        functionName: 'asset',
      })) as string;
      push(
        checks,
        group,
        `vault asset is ${entry.asset}`,
        onChainAsset.toLowerCase() === asset.toLowerCase(),
        `asset()=${onChainAsset}`,
      );
    }

    if (entry.protocol === 'aave-v3') {
      const reserve = (await client.readContract({
        address: entry.vaultAddress as Address,
        abi: poolAbi,
        functionName: 'getReserveData',
        args: [asset],
      })) as unknown as { aTokenAddress: string; currentLiquidityRate: bigint };
      const aToken = reserve.aTokenAddress;
      push(
        checks,
        group,
        `Aave reserve for ${entry.asset}`,
        /^0x[0-9a-fA-F]{40}$/.test(aToken) && !/^0x0{40}$/.test(aToken),
        `aToken=${aToken}`,
      );
      push(
        checks,
        group,
        'reserve has a live rate read',
        typeof reserve.currentLiquidityRate === 'bigint',
        `liquidityRate=${String(reserve.currentLiquidityRate)}`,
      );
    }
  } catch (error) {
    push(checks, group, 'on-chain read', false, (error as Error).message);
  }
}

/** Non-EVM: the adapter's own verified read must succeed. */
async function checkAdapterVault(
  checks: PreflightCheck[],
  entry: VaultRegistryEntry,
): Promise<void> {
  const group = `vault:${entry.id}`;
  const adapter = earnAdapters.get(entry.chain, entry.protocol);
  if (!adapter) {
    push(checks, group, 'adapter registered', false, `no adapter for ${entry.protocol} on ${entry.chain}`);
    return;
  }
  try {
    const snapshot = await adapter.getVault(entry.id);
    push(
      checks,
      group,
      'protocol read',
      snapshot.vaultAddress.toLowerCase() === entry.vaultAddress.toLowerCase(),
      `status=${snapshot.status} tvl=$${snapshot.tvlUsd.toFixed(0)} apy=${
        snapshot.apy ? `${snapshot.apy.total.toFixed(2)}%` : 'unavailable'
      }`,
    );
    push(checks, group, 'vault accepts deposits now', snapshot.status === 'active', `status=${snapshot.status}`);
  } catch (error) {
    push(checks, group, 'protocol read', false, (error as Error).message);
  }
}

function canaryAmountFor(entry: VaultRegistryEntry): string {
  // The preflight only ever checks the canary size, never a production amount.
  const cap = Math.min(CANARY_AMOUNT_CAP_USD, 10);
  const decimals = entry.chain === 'stellar' ? 0 : 2;
  return cap.toFixed(decimals);
}

async function checkEvmGasAndFunds(
  checks: PreflightCheck[],
  entry: VaultRegistryEntry,
  user: { userId: string; walletAddress?: string } | null,
): Promise<void> {
  const group = `gas:${entry.chain}`;
  if (!user) {
    push(checks, group, 'canary wallet', false, 'EARN_CANARY_USER_ID is not set (or the user does not exist)');
    return;
  }
  push(checks, group, 'canary wallet', Boolean(user.walletAddress), user.walletAddress ?? 'no EVM wallet');
  if (!user.walletAddress) return;
  try {
    const adapter = earnAdapters.get(entry.chain, entry.protocol);
    if (!adapter) {
      push(checks, group, 'adapter registered', false, `${entry.protocol} on ${entry.chain}`);
      return;
    }
    const quote = await adapter.prepareDeposit({
      userId: user.userId,
      vaultId: entry.id,
      amount: canaryAmountFor(entry),
      idempotencyKey: 'earn:preflight',
    });
    const prepared = quote.transaction as Extract<PreparedTransaction, { kind: 'evm' | 'evm-batch' }>;
    const coverage = await checkGasCoverage(prepared, user.walletAddress as Address);
    push(
      checks,
      group,
      'gas covers the canary deposit',
      coverage.covered,
      coverage.covered
        ? `balance=${formatWei(coverage.balanceWei)} fee=${formatWei(coverage.feeWei)}`
        : `${coverage.message ?? gasShortMessage(entry.chain)} (balance=${formatWei(coverage.balanceWei)} fee=${formatWei(coverage.feeWei)})`,
    );
  } catch (error) {
    push(checks, group, 'gas estimate', false, (error as Error).message);
  }
}

async function checkEvmCanaryBalance(
  checks: PreflightCheck[],
  entry: VaultRegistryEntry,
  user: { walletAddress?: string } | null,
): Promise<void> {
  const group = `canary:${entry.chain}`;
  if (!user?.walletAddress) {
    push(checks, group, 'canary holds the test amount', false, 'no canary wallet');
    return;
  }
  try {
    const decimals = stablecoinDecimals(entry.chain, entry.asset);
    const balance = await evmClient(entry.chain).readContract({
      address: stablecoinAddress(entry.chain, entry.asset),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [user.walletAddress as Address],
    });
    const units = Number(balance) / 10 ** decimals;
    push(checks, group, 'canary holds the test amount', units >= CANARY_AMOUNT_CAP_USD, `${units.toFixed(2)} ${entry.asset}`);
  } catch (error) {
    push(checks, group, 'canary holds the test amount', false, (error as Error).message);
  }
}

async function checkRpc(checks: PreflightCheck[], chain: EarnChain): Promise<void> {
  const group = `rpc:${chain}`;
  const rpcVar = chainRpcVar(chain);
  if (!process.env[rpcVar]?.trim()) {
    push(checks, group, 'RPC configured', false, `${rpcVar} is not set`);
    return;
  }
  push(checks, group, 'RPC configured', true, rpcVar);
  try {
    if (isEvmChain(chain)) {
      const chainId = await evmClient(chain).getChainId();
      const expected = EXPECTED_CHAIN_ID[chain];
      push(checks, group, 'chain id', chainId === expected, `expected ${expected}, received ${chainId}`);
      push(checks, group, 'RPC reachable', true, `chain id ${chainId}`);
      const bundlerVar = chainBundlerVar(chain);
      if (bundlerVar) {
        push(checks, group, 'bundler configured', Boolean(process.env[bundlerVar]?.trim()), bundlerVar);
      }
    } else if (chain === 'solana') {
      const { Connection } = await import('@solana/web3.js');
      const connection = new Connection(process.env[rpcVar]!.trim(), 'confirmed');
      const slot = await connection.getSlot();
      push(checks, group, 'solana RPC', slot > 0, `slot ${slot}`);
    } else if (chain === 'stellar') {
      const { rpc } = await import('@stellar/stellar-sdk');
      const server = new rpc.Server(process.env[rpcVar]!.trim());
      const ledger = await server.getLatestLedger();
      push(checks, group, 'soroban RPC', ledger.sequence > 0, `ledger ${ledger.sequence}`);
      push(
        checks,
        group,
        'USDC SAC configured',
        Boolean(process.env.STELLAR_USDC_SAC?.trim()),
        'STELLAR_USDC_SAC',
      );
    }
  } catch (error) {
    push(checks, group, 'RPC reachable', false, (error as Error).message);
  }
}

async function checkNonEvmCanary(
  checks: PreflightCheck[],
  entry: VaultRegistryEntry,
  user: { userId: string; privateKey?: string } | null,
): Promise<void> {
  const group = `canary:${entry.chain}`;
  if (!user) {
    push(checks, group, 'canary wallet', false, 'EARN_CANARY_USER_ID is not set');
    return;
  }
  try {
    const record = await User.findById(user.userId).select('+privateKey');
    if (!record) {
      push(checks, group, 'canary wallet', false, 'user not found');
      return;
    }
    if (entry.chain === 'solana') {
      const { resolveSolanaAccount } = await import('../services/solanaWallet.js');
      const account = await resolveSolanaAccount(record as any, 'mainnet');
      const { Connection, PublicKey } = await import('@solana/web3.js');
      const connection = new Connection(process.env.SOLANA_RPC_URL_MAINNET!.trim(), 'confirmed');
      const lamports = await connection.getBalance(new PublicKey(account.address));
      push(checks, group, 'SOL covers fees', lamports >= 10_000_000, `${(lamports / 1e9).toFixed(4)} SOL`);
      const adapter = earnAdapters.get('solana', 'jupiter-lend');
      if (adapter) {
        const quote = await adapter.prepareDeposit({
          userId: user.userId,
          vaultId: entry.id,
          amount: canaryAmountFor(entry),
          idempotencyKey: 'earn:preflight',
        });
        push(
          checks,
          group,
          'deposit transaction builds',
          quote.transaction.kind === 'solana' && quote.transaction.transaction.length > 0,
          'unsigned Solana transaction returned by Jupiter',
        );
      }
    } else if (entry.chain === 'stellar') {
      const { resolveStellarAccount } = await import('../services/stellarWallet.js');
      const account = await resolveStellarAccount(record as any, 'mainnet');
      const { rpc } = await import('@stellar/stellar-sdk');
      const server = new rpc.Server(process.env.STELLAR_SOROBAN_RPC_URL_MAINNET!.trim());
      const details = (await server.getAccount(account.address)) as unknown as {
        balances: { asset_type: string; balance: string }[];
      };
      const xlm = details.balances.find(balance => balance.asset_type === 'native');
      const lumens = Number(xlm?.balance ?? 0);
      push(checks, group, 'XLM covers fees', lumens >= 1, `${lumens.toFixed(4)} XLM`);
      const adapter = earnAdapters.get('stellar', 'blend-v2');
      if (adapter) {
        const quote = await adapter.prepareDeposit({
          userId: user.userId,
          vaultId: entry.id,
          amount: canaryAmountFor(entry),
          idempotencyKey: 'earn:preflight',
        });
        push(
          checks,
          group,
          'deposit transaction builds',
          quote.transaction.kind === 'stellar' && quote.transaction.xdr.length > 0,
          'unsigned Soroban transaction returned by Blend',
        );
      }
    }
  } catch (error) {
    push(checks, group, 'canary wallet', false, (error as Error).message);
  }
}

async function checkDatabase(checks: PreflightCheck[]): Promise<void> {
  const group = 'database';
  if (mongoose.connection.readyState !== 1) {
    push(checks, group, 'connected', false, 'mongoose connection is not ready');
    return;
  }
  push(checks, group, 'connected', true, mongoose.connection.name || 'database');
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('no database handle');
    const names = new Set((await db.listCollections().toArray()).map(collection => collection.name));
    push(checks, group, 'earn ledger collection', names.has('earnledgerentries'), 'earnledgerentries');
    push(checks, group, 'earn controls collection', names.has('earncontrols'), 'earncontrols');

    const indexes = await EarnLedgerEntry.collection.indexes();
    const hasIdempotency = indexes.some(
      index => index.unique === true && index.key.userId === 1 && index.key.idempotencyKey === 1,
    );
    const hasHash = indexes.some(index => index.unique === true && index.key.transactionHash === 1);
    push(checks, group, 'unique idempotency index', hasIdempotency, 'userId_1_idempotencyKey_1');
    push(checks, group, 'unique transaction hash index', hasHash, 'transactionHash_1');
    if (!hasIdempotency || !hasHash) {
      push(checks, group, 'migration', false, 'run `npm run earn:migrate`');
    }
  } catch (error) {
    push(checks, group, 'schema', false, (error as Error).message);
  }
}

async function checkKillSwitches(
  checks: PreflightCheck[],
  entries: readonly VaultRegistryEntry[],
  now: Date,
): Promise<void> {
  const group = 'kill-switch';
  if (mongoose.connection.readyState !== 1) {
    push(checks, group, 'read from database', false, 'database is not connected');
    return;
  }
  try {
    const rows = await EarnControl.find({ disabled: true }).select('key reason').lean<{ key: string; reason?: string }[]>();
    const disabled = new Set(rows.map(row => row.key));
    push(
      checks,
      group,
      'read from database',
      true,
      rows.length ? rows.map(row => row.key).join(', ') : 'no kill switches set',
    );
    for (const pair of new Set(entries.map(entry => `${entry.chain}:${entry.protocol}`))) {
      const [chain, protocol] = pair.split(':') as [EarnChain, EarnProtocol];
      const enablement = chainProtocolEnablement(chain, protocol, now);
      const killed = disabled.has('earn:global') || disabled.has(`protocol:${protocol}`);
      push(
        checks,
        group,
        `${protocol} on ${chain}`,
        enablement.enabled && !killed,
        killed ? 'disabled by kill switch' : enablement.enabled ? 'enabled' : enablement.reason ?? 'disabled',
      );
    }
  } catch (error) {
    push(checks, group, 'read from database', false, (error as Error).message);
  }
}

/**
 * Runs the full matrix. Returns a report; never throws for a failed check.
 * Callers decide what to do with `ok` (the CLI exits non-zero, the canary
 * refuses to start).
 */
export async function runPreflight(options: PreflightOptions = {}): Promise<PreflightReport> {
  registerEarnAdapters();
  const startedAt = new Date().toISOString();
  const checks: PreflightCheck[] = [];
  const entries = entriesFor(options);
  const now = options.now ?? new Date();

  for (const issue of earnEnvironmentIssues(now)) {
    push(checks, 'environment', issue.variable, false, issue.problem);
  }
  if (earnEnvironmentIssues(now).length === 0) {
    push(checks, 'environment', 'fail-closed validation', true, 'no issues');
  }

  const chains = [...new Set(entries.map(entry => entry.chain))];
  for (const chain of chains) await checkRpc(checks, chain);

  const user = await canaryUser();
  for (const entry of entries) {
    if (isEvmChain(entry.chain)) {
      await checkEvmVault(checks, entry);
      await checkEvmGasAndFunds(checks, entry, user);
      await checkEvmCanaryBalance(checks, entry, user);
    } else {
      await checkAdapterVault(checks, entry);
      await checkNonEvmCanary(checks, entry, user);
    }
  }

  await checkDatabase(checks);
  await checkKillSwitches(checks, entries, now);

  return {
    ok: checks.every(check => check.state === 'pass'),
    startedAt,
    finishedAt: new Date().toISOString(),
    checks,
  };
}

/** Renders the report as an aligned pass/fail table. */
export function formatPreflight(report: PreflightReport): string {
  const rows = report.checks.map(check => [
    check.state === 'pass' ? 'PASS' : 'FAIL',
    check.group,
    check.name,
    check.detail,
  ]);
  const widths = [4, 0, 0, 0];
  for (const row of rows) {
    widths[1] = Math.max(widths[1], row[1].length);
    widths[2] = Math.max(widths[2], row[2].length);
  }
  const line = (row: string[]) =>
    `${row[0].padEnd(widths[0])}  ${row[1].padEnd(widths[1])}  ${row[2].padEnd(widths[2])}  ${row[3]}`;
  const header = line(['STATE', 'GROUP', 'CHECK', 'DETAIL']);
  return [header, '-'.repeat(header.length), ...rows.map(line)].join('\n');
}
