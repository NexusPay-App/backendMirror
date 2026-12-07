# NexusPay Earn — Go-Live Report

**Date:** 2026-12-04
**Verdict:** Engineering work is complete and every automated check is green.
**Earn is not launchable yet**: all eight chain/protocol pairs are disabled by
default, and two high-severity advisories sit in packages Earn imports at
runtime (§A8). Nothing in this report was broadcast to a chain, and no
production data was written.

Companion document: [`EARN_RUNBOOK.md`](./EARN_RUNBOOK.md).

---

## A. Verified live

### A1. Compilation

| Check | Command | Result |
| --- | --- | --- |
| Backend types | `npx tsc --noEmit` (`backendMirror`) | exit 0, no errors |
| Frontend types | `npx tsc --noEmit` (`nexuspayapp`) | exit 0, no errors |
| Frontend production build | `npm run build` (`nexuspayapp`) | exit 0 |

### A2. Full backend test suite

```
Test Suites: 66 passed, 66 total
Tests:       501 passed, 501 total
Time:        134.2 s
```

Run with `npx jest --runInBand` against a real MongoDB container
(`nexuspay-earn-mongo`, MongoDB 7, host port 27018). One earlier run failed a
single live Aave test on a timeout to the public Arbitrum RPC; the fixture now
uses `https://arbitrum-one-rpc.publicnode.com` and the suite passes end to end.
Production still refuses to start without an explicit `ARBITRUM_RPC_URL`;
there is no public fallback in `src/earn`.

### A3. Earn-specific suites — 85 tests, 8 files, all passing

| File | Tests |
| --- | ---: |
| `tests/earnLive.test.ts` | 14 |
| `tests/earnGas.test.ts` | 16 |
| `tests/earnLedger.db.test.ts` | 15 |
| `tests/earnEnablement.test.ts` | 11 |
| `tests/earnRisk.test.ts` | 9 |
| `tests/earnRegistry.test.ts` | 8 |
| `tests/earnCanaryGuards.test.ts` | 8 |
| `tests/earnPreflight.test.ts` | 4 |

What these actually prove:

- **Registry integrity** — every registry vault is served by a registered
  adapter; `vaultRegistry` and `verificationManifest` agree; no placeholder
  addresses, no default APY.
- **Live reads** (real mainnet RPC / APIs, read-only): Ethereum, Base and
  Arbitrum Aave reserves; Base and Ethereum Morpho vault state; Jupiter USDC and
  USDT rates; the Blend V2 Fixed pool; both Arc vaults incl. `asset() == USDC`,
  `asset() == EURC` and the Earn Kit listing; and that the Arc vault rejects a
  deposit from a user with no wallet.
- **Gas** — a real `eth_estimateGas` for the canary deposit, the Arc 20 Gwei
  max-fee floor, and balance-aware messages.
- **Ledger, real database** — unique `(userId, idempotencyKey)` replay
  protection, unique `transactionHash`, daily accrual idempotency, and a live
  kill-switch row that blocks the next write without a redeploy.
- **Enablement** — a pair is usable only when `EARN_ENABLE_<PROTOCOL>=true`
  **and** a `passed` canary report for that exact chain/protocol exists inside
  the freshness window; expired and failed reports close the pair; no bypass in
  production. Default-off is asserted for every registry vault.
- **Canary guards** — amounts above $10 are refused (not clamped), unknown
  chains/protocols are refused, and a canary without a green preflight never
  reaches the chain.

### A4. Live protocol state (read on 2026-12-04, read-only)

| Pair | Reading | Notes |
| --- | --- | --- |
| Aave V3 · Base USDC | 3.99% variable, $412M TVL, $388M withdrawable | live reserve |
| Aave V3 · Ethereum / Arbitrum USDC + USDT | reserve + rate returned for all four | live |
| Morpho · Base Gauntlet USDC Prime | 4.00% net, $394.9M TVL | liquidity reported as `null` → UI `—` |
| Morpho · Ethereum Gauntlet USDC Prime | vault state read | live |
| Jupiter Lend · Solana USDC | 3.73% base + 0.26% incentives | `jlUSDC` |
| Jupiter Lend · Solana USDT | rate returned | live |
| Blend V2 · Stellar Fixed | 6.05%; TVL $39.25M; liquidity $7.93M | liquidity = supply − borrows |
| Circle Earn Kit · Arc USDC | 0.38%, $80.1M TVL | Galaxy vault, ERC-4626 verified |
| Circle Earn Kit · Arc EURC | active | Galaxy EURC vault verified |

Delisted during this work: **Morpho Steakhouse High Yield USDC** (live read:
$4,224 TVL, 0.00% net APY). Arc is real and verifiable — mainnet since
2026-09-16, chain 5042, USDC gas; both vaults were confirmed on chain this
session.

### A5. Screenshots

15 PNGs in `docs/screenshots/`, captured with Playwright at 360/390/768 px in
both schemes. The app ships a single dark theme, so the light captures render
identically — they exist to prove no theme-dependent regression, not to show a
light design.

| File | Viewed |
| --- | --- |
| `earn-dark-360.png`, `earn-dark-390.png`, `earn-dark-768.png` | yes |
| `earn-light-360.png`, `payments-light-360.png` | yes |
| `payments-dark-360.png`, `payments-dark-390.png`, `payments-dark-768.png` | yes |
| `earn-deposit-dialog-dark-390.png` | yes |
| `earn-history-dark-390.png`, `earn-positions-dark-390.png` | yes |
| `earn-light-390.png`, `earn-light-768.png`, `payments-light-390.png`, `payments-light-768.png` | captured, not individually viewed |

Harness: `nexuspayapp/e2e/earn-visual.mjs` (test-only; intercepts `/api/**` with
fixtures — it is not imported by production code). Fixes made from the visual
review: the mobile summary now uses three compact columns like payments; TVL uses
compact notation (`$412M`) to stop it colliding with the APY block; history and
positions use the same single-card divided-row pattern as `/transactions`.
Known cosmetic issue: at 360 px the Morpho liquidity `—` and the USD labels wrap
onto a second line in some cards.

### A6. No simulation, no invented data

Removed during this work: adapter `unavailable()` snapshots that looked like real
vaults, Morpho "liquidity = TVL", the hardcoded disclosure fallback in
`EarnScreen`, the `earnStatus.betaOpen` lie, and a "Low liquidity" pill that
showed when liquidity was unknown. A vault that cannot be read now returns 503
instead of a guess. Missing configuration throws and names the variable; there
are no RPC or protocol-address fallbacks left in `src/earn`.

### A7. Fail-closed defaults

- `EARN_ENABLE_*` unset → every pair closed; boot only requires the variables of
  enabled pairs.
- Enablement needs **both** the flag and a fresh `passed` canary report;
  reports are per chain/protocol and expire after 30 days by default.
- `EARN_DISABLED=true` stops all writes; database kill switches block deposits
  per protocol/vault and withdrawals globally, and cannot be overridden by env.
- Canary amount is capped at **$10 in code**; larger values are refused, and the
  canary refuses to run unless the real preflight is green.

Measured fail-closed behaviour: `npm run earn:preflight` with the local
placeholder config exits **1** and names every missing variable
(`BASE_RPC_URL`, `ARBITRUM_RPC_URL`, `SOLANA_RPC_URL_MAINNET`,
`STELLAR_SOROBAN_RPC_URL_MAINNET`) while reporting the unreachable Atlas
cluster and the unauthenticated placeholder RPC — no check is skipped and no
default endpoint is substituted.

### A8. Dependency audit

`npm audit --omit=dev` (production dependencies only; same scope in every row):

| Stage | Total | Critical | High | Moderate | Low |
| --- | ---: | ---: | ---: | ---: | ---: |
| Session start (Node 22, before any change) | 47 | 0 | 25 | 15 | 7 |
| After `zod` 4.6.7 + WalletConnect 2.26.1 overrides | 30 | **0** | 3 | 20 | 7 |
| Final, after removing `@circle-fin/earn-kit` | **21** | **0** | **3** | 18 | 0 |

Full tree including devDependencies at the end: 45 (0 critical, 3 high, 42
moderate). The earlier 71/2/53 row from the first pass was the full tree; this
table keeps one scope throughout so the numbers are comparable.

Fixes applied (all verified by the full suite above):

- `mongoose` 9.11.1 → 9.13.2.
- `ws` overridden to 8.23.1 (8.x) and 7.5.14 (7.x).
- `cross-spawn` overridden to 7.1.2 (cleared both criticals).
- `joi` under `africastalking` → 18.3.2.
- `abitype` → 1.3.0, `decode-uri-component` → 0.5.1.
- `zod` overridden to **4.6.7** (first patched release) across the production
  graph. The full suite passes with it. The only incompatibility was our own
  `src/middleware/validation.ts`, which used the zod 3 `AnyZodObject` type and
  `ZodError.errors`; it now uses `ZodType` and `ZodError.issues`.
- `@walletconnect/{core,sign-client,universal-provider,utils,ethereum-provider}`
  overridden to **2.26.1**, the first release outside the advisory range. That
  also lifts `@reown/appkit` to 1.8.19 and clears the Reown/wagmi/`x402` chain.
  `thirdweb` stays at 5.121.6: 5.122.1 is the latest 5.x and still pins
  WalletConnect 2.21.8, so no upstream release unpins it. Caveat: nothing in the
  suite opens a WalletConnect session, so that override is verified by install,
  both typechecks, the build and the full suite — not by a live session. It is
  the browser wallet-connector path; the server never instantiates it.
- `@circle-fin/earn-kit` **removed**. Its zod pin cannot be overridden: the
  package calls `z.function().returns()`, which zod 4 removed, and it fails at
  import time. The Arc vaults are read straight from their ERC-4626 contracts
  instead (`src/earn/adapters/arcErc4626.ts`).

**Residual high advisories — 3 packages, one root cause, all pre-existing in the
payment stack:**

| Package | Status | Reason | Reachable from Earn? |
| --- | --- | --- | --- |
| `bigint-buffer` 1.1.5 | Pre-existing, unfixable | GHSA-3gc7-fjrx-p6mg (buffer overflow in `toBigIntLE`); the advisory covers `<= 1.1.5`, which is the latest release. No patched version exists and npm's suggested fix is a downgrade of `@solana/spl-token` to 0.1.8. | **No.** Earn imports `@solana/web3.js` only. |
| `@solana/buffer-layout-utils` | Pre-existing, inherited | Flagged only because it depends on `bigint-buffer`. | **No.** Not imported anywhere in `src/earn`. |
| `@solana/spl-token` 0.4.15 | Pre-existing, inherited | Flagged through `@solana/buffer-layout-utils`; the only npm fix is a downgrade, not a patch. | **No.** Imported only by `src/stocks/market.ts`, `src/stocks/solFunding.ts` and `src/services/solanaTransfers.ts` (payments path). |

**Earn-path advisories: zero.** `thirdweb` (used by `src/earn/executor.ts` for
`sendTransaction`) is clean once zod and WalletConnect are overridden; the zod 3
tree that could not be upgraded was `@circle-fin/earn-kit`'s, and that package is
gone. What that cost, stated plainly: ARC APY is not published on chain, so both
Arc vaults now report `apy: null` and the UI renders `—` instead of a rate, and
the `CIRCLE_EARN_API_KEY` requirement is gone with the service. Deposit
availability for Arc is read from the on-chain `maxDeposit(receiver)` call; it is
currently `0` for every receiver on both vaults, so they report `paused`.

### A9. Not verified — no transaction was ever sent

The canary (`npm run earn:canary`) and the deposit/withdraw HTTP paths were
**not** executed. There are no funded canary wallets and no production MongoDB in
this environment. The canary's guards, refusal
paths and amount cap were tested; its money movement was not. Treat that as the
one unproven layer.

---

## B. Waiting on me

### B1. Values only you can provide

| Variable(s) | Where to get it | Needed for |
| --- | --- | --- |
| `EARN_CANARY_USER_ID` | `_id` of the account that will hold the $10 canary | preflight + canary |
| `ETHEREUM_RPC_URL`, `BASE_RPC_URL`, `ARBITRUM_RPC_URL`, `ARC_RPC_URL` | Alchemy/Infura/QuickNode etc. (paid tier; the code has no public fallback) | boot + preflight |
| `*_BUNDLER_URL` for the same chains | same provider or thirdweb Engine | EVM deposits |
| `SOLANA_RPC_URL_MAINNET`, `SOLANA_BUNDLER_URL_MAINNET` | Helius/Triton | Jupiter |
| `STELLAR_SOROBAN_RPC_URL_MAINNET`, `STELLAR_USDC_SAC` | Stellar RPC provider + the USDC Stellar Asset Contract id | Blend |
| `EARN_BETA_ALLOWLIST` (or `EARN_BETA_OPEN=true`) | your decision | staging access |
| `MONGODB_URI` | Atlas cluster | production |
| `EARN_VAULT_CAP_*`, `EARN_PROTOCOL_CAP_*` | your risk limits | caps |

`backendMirror/.env.example` is the full manifest with one line per variable.

### B2. Funded wallets

| Chain | Address to fund | Amount |
| --- | --- | --- |
| Ethereum | canary `EARN_CANARY_USER_ID` smart account | ≥ $10 USDC + ~0.005 ETH gas |
| Base | same | ≥ $10 USDC + ~0.001 ETH gas |
| Arbitrum | same | ≥ $10 USDC + ~0.005 ETH gas |
| Arc | same | ≥ $10 USDC (gas is paid in **USDC**) |
| Solana | canary wallet | ≥ $10 USDC + 0.05 SOL |
| Stellar | canary wallet | ≥ $10 USDC + 20 XLM |

### B3. Commands, in order

```bash
cd backendMirror
npm ci                                # Node 24.21.0; package.json asks >=24.21.0 <25
npm run earn:migrate
npm run earn:preflight                # must be all-PASS before anything else

npm run earn:canary -- --chain base --protocol aave-v3        # real $10 in/out
npm run earn:canary -- --chain arbitrum --protocol aave-v3
npm run earn:canary -- --chain ethereum --protocol aave-v3
npm run earn:canary -- --chain ethereum --protocol morpho
npm run earn:canary -- --chain solana --protocol jupiter-lend
npm run earn:canary -- --chain stellar --protocol blend-v2
npm run earn:canary -- --chain arc --protocol arc-erc4626
```

Then set `EARN_ENABLE_<PROTOCOL>=true` only for the chains/protocols whose canary
passed, set `EARN_CANARY_REPORT_DIR`, restart, and confirm
`GET /api/earn/status` reports `enabled: true` with the vault cards showing
**Open**. Full detail in `EARN_RUNBOOK.md` §5.

### B4. Decisions outstanding

1. **Dependency sign-off** (§A8) — the Earn path is now advisory-free; the three
   remaining highs are the pre-existing `@solana/spl-token` → `bigint-buffer`
   chain in the payments path, with no patched release. Decide whether to accept
   them for launch or pin a fresh `@solana/spl-token` once it drops
   `buffer-layout-utils`.
2. **Bank the $10 canary per chain** — for seven pairs that is ~$70 plus gas
   exposure, recoverable via the canary's own withdrawal.
3. **Caps, allowlist and fee** — pick values and confirm Earn stays fee-free
   (the disclosure currently says no fee is charged).
4. **Disclosure legal review** — variable APY, curator/liquidity/smart-contract
   risk, withdrawal delays.
5. **Arc** — no Circle key needed any more, but `maxDeposit()` is `0` for every
   receiver today, so both vaults report `paused`. Confirm with Circle/Galaxy
   whether deposits reopen before spending a canary on Arc.
6. **Node runtime** — production must run `>=24.21.0 <25`. The full suite,
   both typechecks and the frontend build now pass on **24.21.0** with
   `engine-strict=true` (no `--engine-strict=false`), so nothing is unverified
   on the deploy runtime.

### B5. What is deliberately left off

- All eight pairs: `EARN_ENABLE_*` unset, DB kill switches empty, no canary
  report exists.
- Morpho Steakhouse High Yield USDC: delisted (dead vault).
- Morpho liquidity display: `—` until the API exposes scalar liquidity.
- Arc's `EARN_ENABLE_ARC_ERC4626`: disabled because `maxDeposit()` reads `0` on
  both vaults (deposits closed on chain), not because of a dependency.
