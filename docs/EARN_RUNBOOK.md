# NexusPay Earn — Runbook

Last updated: 2026-12-04 · Status: **hardened, everything disabled by default, not launched**

Earn lets users supply USDC/USDT (EURC on Arc) to lending protocols and see a
variable APY, their position, and withdrawals inside NexusPay.

---

## 1. What is wired

| Chain | Protocol | Vault selection | Enabled by default |
| --- | --- | --- | --- |
| Solana | Jupiter Lend | jlUSDC / jlUSDT, verified from `api.jup.ag/lend/v1/earn/tokens` | no |
| Base | Aave V3 | Pool `0xA238…d1c5`, USDC reserve | no |
| Ethereum | Aave V3 | Pool `0x8787…a4E2`, USDC + USDT reserves | no |
| Arbitrum | Aave V3 | Pool `0x794a…14aD`, USDC + USDT reserves | no |
| Base | Morpho | Gauntlet USDC Prime | no |
| Ethereum | Morpho | Gauntlet USDC Prime | no |
| Stellar | Blend V2 | Fixed pool `CAJJ…BXBD`, supply-only | no |
| Arc | Circle Earn Kit | Galaxy USDC, Galaxy EURC (ERC-4626, verified on chain) | no |

Every row above starts **closed**. Opening one requires a passing canary report
for that exact chain/protocol plus its `EARN_ENABLE_*` flag (§5).

Changes made during the go-live hardening (2026-12-04):

- **Arc verified and wired.** Arc mainnet is live (chain 5042, USDC gas,
  https://docs.arc.io/app-kit/earn). The official Earn Kit service
  (`exploreVaults({ chain: 'Arc' })`) lists active vaults; two were confirmed
  on chain as ERC-4626 vaults whose `asset()` is Arc USDC / Arc EURC.
- **Morpho Steakhouse High Yield USDC delisted.** A live read returned
  $4,224 TVL at a 0.00% net APY. It was removed from the registry and manifest
  rather than shown as a dead product.
- **Morpho liquidity is reported as unknown (`null`)** instead of being faked
  from TVL. The UI renders `—`.
- **Blend liquidity is `supply − borrows`** read from the pool ledger.
- Aave USDT on **Base** was removed earlier after a live read showed no reserve.

All vault addresses live in `src/earn/vaultRegistry.ts` and are duplicated in
`src/earn/verificationManifest.ts`. `tests/earnRegistry.test.ts` fails if the two
disagree — that is the re-verification gate. Never edit only one file.

### API

All under `/api/earn`, authenticated:

- `GET /vaults`, `GET /vaults/:id` — vault, APY split, status, liquidity (may be
  `null`), caps, `depositsOpen` and `blockedReason`.
- `GET /positions` — user's positions with accrued yield and principal.
- `GET /history` — deposits, withdrawals and daily yield snapshots.
- `GET /status` — adapter/registry state and per-adapter enablement (no secrets).
- `GET /disclosure` — current disclosure text and version.
- `POST /deposit` `{ vaultId, amount, idempotencyKey }`
- `POST /withdraw` `{ vaultId, amount | "max", idempotencyKey }`

Admin, under `/api/earn/admin` (administrator + fresh session):

- `GET /controls`, `POST /controls` `{ key, disabled, reason }`
- `GET /alerts`
- `GET /status`
- `POST /reconcile`

### UI

`/earn` (`app/earn/page.tsx` + `components/earn/EarnScreen.tsx`) sits behind
`AuthGuard` like `/transactions`, and reuses the payments shell: same header,
container width, typography, dark surfaces, `#0795B0` primary action, dialog and
list rows. Screenshots in `docs/screenshots/` (see `EARN_GO_LIVE_REPORT.md`).

---

## 2. Environment manifest

The full list, with purpose and where to obtain each value, is
[`backendMirror/.env.example`](../.env.example). Rules:

- **No fallback endpoints.** Earn reads `ETHEREUM_RPC_URL`, `BASE_RPC_URL`,
  `ARBITRUM_RPC_URL`, `ARC_RPC_URL`, `SOLANA_RPC_URL_MAINNET`,
  `STELLAR_SOROBAN_RPC_URL_MAINNET` and the matching `*_BUNDLER_URL`s; if one is
  missing the process refuses to start and names it.
- Because everything ships disabled, boot only requires the variables for pairs
  that are **enabled**. Enabling a pair immediately adds its chain's
  requirements to the boot check.
- `src/config/env.ts` calls `validateEarnEnvironment()` before the server
  listens. The error lists every offending variable at once.
- Invalid switch values (`EARN_ENABLE_MORPHO=yes`) are rejected by name.

Key variables:

| Variable | Required | Purpose |
| --- | --- | --- |
| `EARN_ENABLE_<PROTOCOL>` | to open a pair | `AAVE_V3`, `MORPHO`, `JUPITER_LEND`, `BLEND_V2`, `ARC_ERC4626` |
| `EARN_CANARY_REPORT_DIR` | production, when any pair is enabled | Directory holding canary reports (default `./var/earn-canary`) |
| `EARN_CANARY_MAX_AGE_DAYS` | optional | Report validity window (default 30) |
| `EARN_CANARY_USER_ID` | preflight + canary | Mongo `_id` of the funded canary account |
| `EARN_BETA_ALLOWLIST` | production | Comma-separated user ids (or `EARN_BETA_OPEN=true`) |
| `EARN_DISABLED` | optional | `true` stops all Earn writes |
| `EARN_KILL_SWITCH` | optional | `all`, a protocol, or a vault id (deposits only) |

Limits (`EARN_MIN_DEPOSIT_USD`, `EARN_USER_MAX_USD`, per-vault/protocol caps) are
in §6.

---

## 3. Migrations

```bash
npm run earn:migrate
```

Creates `earnledgerentries` / `earncontrols` and the unique indexes:

- `(userId, idempotencyKey)` unique — one replay per key.
- `transactionHash` unique + sparse — one ledger row per chain transaction.
- partial unique `(userId, vaultId, accrualDay)` for daily yield rows.

Idempotent. Preflight fails if the indexes are missing.

---

## 4. Preflight (`npm run earn:preflight`)

Read-only. Never signs or broadcasts. Prints a PASS/FAIL table and exits `1` if
anything fails.

```bash
npm run earn:preflight
```

It checks, for every registry vault:

1. **Environment** — `validateEarnEnvironment()` issues.
2. **RPC** — reachable, correct chain id (`1`, `8453`, `42161`, `5042` for EVM;
   Solana slot; Soroban ledger), bundler present for EVM.
3. **Addresses** — contract code exists; the stablecoin is deployed; Morpho and
   Arc vaults' `asset()` equals the expected token; Aave's reserve returns a
   non-zero aToken and a live rate.
4. **Gas** — a real `eth_estimateGas` for the canary deposit plus the canary
   wallet's native balance; Solana/XLM balances for the non-EVM chains.
5. **Canary funds** — the canary account holds at least $10 of the asset.
6. **Database** — connection, collections, unique indexes.
7. **Kill switches** — read from the real database, per pair, with the effective
   enablement state.

A red preflight is the canary's stop condition.

---

## 5. Canary (`npm run earn:canary`)

Moves **real money**: one $10 deposit, one full withdrawal. The amount is capped
at $10 in code (`CANARY_AMOUNT_CAP_USD`); `--amount` above 10 is refused, never
trimmed.

```bash
# one of the eight pairs
npm run earn:canary -- --chain base --protocol aave-v3
npm run earn:canary -- --chain ethereum --protocol morpho
npm run earn:canary -- --chain solana --protocol jupiter-lend
npm run earn:canary -- --chain stellar --protocol blend-v2
npm run earn:canary -- --chain arc --protocol arc-erc4626
```

Order per pair:

1. Run preflight for just that chain/protocol. Any red check → exit `2`, no
   transaction.
2. Confirm `EARN_CANARY_USER_ID` exists and the vault status is `active`.
3. Write a ledger intent, build the deposit, execute, wait for chain
   confirmation, mark the ledger confirmed.
4. Verify: ledger row `confirmed`, hash matches, explorer link matches the
   adapter's link, position ≥ 99% of the deposit.
5. Withdraw `max`, wait for confirmation, verify the ledger and that the
   position is drained.
6. Write `<chain>__<protocol>.json` to `EARN_CANARY_REPORT_DIR`.

Exit codes: `0` pass, `1` failed canary, `2` refused (preflight red / bad args /
missing env). A failed run writes a `failed` report, which never enables
anything.

### Enabling a protocol after a passing canary

1. `npm run earn:canary -- --chain <chain> --protocol <protocol>` → `passed`.
2. Set `EARN_ENABLE_<PROTOCOL>=true` (e.g. `EARN_ENABLE_MORPHO=true`).
3. Set `EARN_CANARY_REPORT_DIR` (production) to the directory holding the reports.
4. Set the chain's RPC + bundler variables and `EARN_BETA_ALLOWLIST` (or
   `EARN_BETA_OPEN=true`).
5. Restart. Boot validates the new requirements by name.
6. `GET /api/earn/status` must show `enabled: true` for that pair, and the vault
   cards must show **Open** with no `blockedReason`.
7. Re-run the canary every 30 days (or lower `EARN_CANARY_MAX_AGE_DAYS`), before
   the report expires and the pair closes itself.

Enabling is per chain/protocol: `EARN_ENABLE_AAVE_V3=true` needs a report for
Ethereum, Base **and** Arbitrum to open all three.

---

## 6. Limits and kill switches

| Variable | Default | Meaning |
| --- | --- | --- |
| `EARN_MIN_DEPOSIT_USD` | 10 | Per-deposit minimum |
| `EARN_USER_MAX_USD` | 25000 | Per user across vaults |
| `EARN_VAULT_CAP_<VAULT_ID>` | registry `depositCap` | Per vault, e.g. `EARN_VAULT_CAP_AAVE_V3_BASE_USDC=10000` |
| `EARN_PROTOCOL_CAP_<PROTOCOL>` | 50000 | Per protocol, e.g. `EARN_PROTOCOL_CAP_MORPHO=20000` |
| `EARN_LARGE_WITHDRAWAL_USD` | 10000 | Alert threshold |
| `EARN_DEPEG_THRESHOLD` | 0.98 | Stablecoin warning floor |
| `EARN_RECONCILE_INTERVAL_MS` | 60000 | Reconciliation cadence (min 10s) |

Kill switches are layered **on top of** enablement:

- `protocol:<protocol>` and `vault:<id>` block **deposits only**; withdrawals
  keep working.
- `earn:global` blocks deposits **and** withdrawals.
- `EARN_KILL_SWITCH` (env) can add switches but can never override a database
  switch.

Global (stops withdrawals too):

```bash
curl -X POST "$API/api/earn/admin/controls" -b cookies \
  -H 'content-type: application/json' \
  -d '{"key":"earn:global","disabled":true,"reason":"incident"}'
```

Protocol (deposits only; withdrawals still work):

```json
{ "key": "protocol:aave-v3", "disabled": true, "reason": "APY anomaly" }
```

Vault:

```json
{ "key": "vault:morpho-base-gauntlet-usdc-prime", "disabled": true, "reason": "curator review" }
```

Re-enable with `"disabled": false` (the row is deleted). A database switch takes
effect on the next request — no redeploy (proved by
`tests/earnLedger.db.test.ts`).

### Rollback

1. Fastest: `EARN_DISABLED=true` and restart. Reads keep working; no deposit or
   withdrawal executes.
2. Deposits only: set the protocol/vault switch above. Withdrawals stay open so
   users can exit.
3. Full rollback: revert the release. Ledger rows remain; the unique
   `(userId, idempotencyKey)` index prevents a replayed request from
   double-moving funds after the rollback.
4. If a vault/protocol is compromised: set `protocol:<x>` first, then
   `earn:global` only if withdrawals are also unsafe.

---

## 7. Stuck-transaction playbook

1. `GET /api/earn/admin/status` — registry errors, adapters, enablement.
2. Find the row in `earnledgerentries` by `transactionHash` or user id. Statuses:
   `pending` → `submitted` → `confirmed` / `failed` / `review`.
3. `POST /api/earn/admin/reconcile` — polls the chain for every `pending` and
   `submitted` row.
4. No signature after 15 minutes → the job marks it `review` and emits a
   `reconciliation` alert. Check provider logs by `requestId` before retrying.
   **Never let the user retry with the same idempotency key**; the API returns
   the original row instead.
5. Chain says failed → the row is marked `failed`; the user can retry with a
   fresh key.
6. Ambiguous provider timeout → leave `review`, do not re-sign. Escalate.

Alerts (`event: "earn_alert"`): `apy_drop`, `status_change`, `low_liquidity`,
`large_withdrawal`, `depeg`, `reconciliation`. Deduplicated for 30 minutes and
kept in memory for the admin view; ship them to your log pipeline for retention.

Gas-short behaviour: the user pays gas on every chain. A short wallet gets a
clean message naming the gas token — ETH on Ethereum/Base/Arbitrum, **USDC on
Arc**, SOL on Solana, XLM on Stellar — never a raw provider error.

---

## 8. Remaining work (owner: you)

- [ ] Funded canary account (`EARN_CANARY_USER_ID`) on every chain.
- [ ] Paid RPCs + bundlers for Ethereum, Base, Arbitrum, Arc.
- [ ] `STELLAR_USDC_SAC` and Soroban RPC.
- [ ] Run `npm run earn:migrate`, then `npm run earn:preflight`.
- [ ] Run the canary for each pair you want live; then set the flags in §5.
- [ ] Caps and `EARN_BETA_ALLOWLIST` sign-off.
- [ ] Legal review of the disclosure, fee decision, monitoring destination.
- [ ] Resolve `docs/EARN_GO_LIVE_REPORT.md` §B blockers (audit, Arc/Solana deps).
