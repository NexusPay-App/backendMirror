# NexusPay Earn — Security Review

Date: 2026-12-04 · Scope: Earn backend (`src/earn`, `src/controllers/earnController.ts`,
`src/routes/earnRoutes.ts`, `src/routes/earnAdminRoutes.ts`), Earn models, and the
`/earn` client. Status: **review complete; launch blockers remain** (see §7).

---

## 1. Data flow and trust boundaries

`client → authenticate → Earn service → allowlisted adapter → chain`

- The client never supplies a user id, wallet address or contract address that is
  used for signing. `userId` comes from the verified session (`req.user._id`).
- The vault address comes from `getRegistryEntry(vaultId)`; the adapter repeats
  that lookup and rejects anything else. A client cannot pass an arbitrary
  contract.
- Amounts are decimal strings end to end. Base units are produced once, by
  `toUnits`, inside the adapter. No float reaches calldata.
- Signing reuses the existing custody boundary (`signingBoundary`,
  `withKey`/smart-wallet path). Earn introduces no new key handling.
- The EVM executor refuses to send unless the connected smart account address
  matches the user's stored wallet address.

## 2. Authentication and authorisation

- Every `/api/earn` route is behind `authenticate` (JWT + verified session +
  security version).
- Positions and history are filtered by `userId` from the session. No endpoint
  accepts a target user id.
- Admin routes (`/api/earn/admin`) sit behind `authenticateSecurity`,
  `securityRole('administrator')` and `requireFreshSecurityMutation`, matching
  `/api/admin`.
- A non-allowlisted beta user receives `403 BETA_ACCESS_REQUIRED` before any
  vault or chain call.

## 3. Input validation

| Input | Control |
| --- | --- |
| `vaultId` | Must equal a registry id; protocol/chain/asset matrix re-checked. |
| `amount` | `^\d+(\.\d{1,7})$`, `> 0`, `<= 1_000_000_000`; compared with the on-chain position for withdrawals. |
| `idempotencyKey` | `^[A-Za-z0-9:_-]{8,128}$`, unique per user in Mongo. |
| `asset` query | Filter only; unknown assets simply match nothing. |
| Admin control key | `^(earn:global\|protocol:[a-z0-9-]+\|vault:[a-z0-9-]+)$`. |

Unknown vaults produce `UNKNOWN_VAULT`; malformed amounts never reach an adapter.
Provider errors are mapped to generic messages; stack traces and URLs are not
returned.

## 4. Abuse resistance

- Money routes (`POST /deposit`, `POST /withdraw`) are limited to 12 attempts per
  5 minutes per client. This also covers repeated confirmation attempts with a
  stolen session.
- The platform-wide `/api` limiter still applies.
- Every confirmation writes a ledger intent first, so a burst of retries cannot
  create parallel transactions with the same key.
- Caps are checked against **reserved** pending intents, not only confirmed
  volume, so two concurrent deposits cannot both slip under a cap.

## 5. Funds-integrity controls

- **Allowlist + drift test:** `vaultRegistry` is the only source of addresses;
  `verificationManifest` is an independent record. `validateRegistry` fails on an
  address, chain, protocol, asset, source or date change that was not
  re-verified. The test runs in CI (`tests/earnRegistry.test.ts`).
- **Idempotency:** unique `(userId, idempotencyKey)`; a replay returns the original
  row, a different payload under the same key is rejected.
- **Ledger ordering:** `pending` before signing, `submitted` with the signature
  before confirmation, terminal only from chain state. Unique sparse
  `transactionHash` prevents two rows claiming one transaction.
- **Reconciliation:** background every 60s (configurable) plus an admin trigger.
  Rows without a signature for 15 minutes go to `review` and raise an alert.
- **Kill switches:** global, per-protocol and per-vault, database-backed so they
  work without a deploy. Protocol switches stop deposits but leave withdrawals
  open; only `earn:global` stops withdrawals.
- **Withdrawal liquidity:** a `paused` vault blocks withdrawals; a
  `low_liquidity` vault keeps them open but returns a notice that settlement may
  be partial/slow. A `low_liquidity` or `paused` vault blocks deposits.

## 6. Secrets and logging

- No secret is read from the database; all credentials are environment variables.
- `logger` redacts `authorization`, `token`, `secret`, `privateKey`, `otp`,
  `req.body` and provider headers.
- Earn logs are keyed by ledger id (`transactionId`) and include chain, vault and
  protocol, never full provider responses.
- Responses expose only public data: vault addresses, APY, TVL, user positions
  and explorer links.

## 7. Dependency audit

`npm audit --omit=dev` on 2026-12-04:

| Severity | Count |
| --- | --- |
| Critical | 2 |
| High | 45 |
| Moderate | 10 |
| Low | 7 |
| **Total** | **64** |

Relevant findings:

- **`thirdweb` (critical)** — advisory covers the whole installed range.
  `npm audit` suggests thirdweb `5.100.2`, a semver-major downgrade of the stack
  that signs every payment. Not applied.
- **`cross-spawn` 7.0.0–7.0.6 (critical)** — Windows command injection, pulled in
  transitively (via the thirdweb dependency tree). Server runs on Linux, but the
  dependency is still present.
- **`@circle-fin/earn-kit` / `@circle-fin/provider-earn-service` (high)** —
  removed. Its zod 3 pin cannot be overridden (the package calls
  `z.function().returns()`, gone in zod 4), so the Arc vaults are now read and
  executed directly through their ERC-4626 contracts
  (`src/earn/adapters/arcErc4626.ts`). See the go-live report §A8.
- Pre-existing high advisories also affect `ethers`, `viem`, `mongoose`,
  `@solana/spl-token`, `zod`, `africastalking`, WalletConnect/wagmi packages.
  These predate Earn.

Recommendation: schedule a coordinated dependency upgrade (thirdweb, viem,
ethers, wallet SDKs) with a full payment regression and canary before public
launch. Do **not** run `npm audit fix --force`; it would downgrade the signing
stack.

## 8. Findings and launch blockers

1. **Arc is incomplete.** No verified vault, no Circle wallet adapter, every Arc
   deposit rejected. Documented in the registry and runbook.
2. **Dependency audit is not clean** (above) — blocks a production launch.
3. **Compliance review of the disclosure** is pending; the text is in
   `EARN_DISCLOSURE` and served by `GET /api/earn/disclosure`.
4. **Canary not run.** No $10 deposit/withdraw cycle has executed on any chain in
   this environment (no funded wallets, no database connection).
5. **Admin view is API-only** (`/api/earn/admin/*`); there is no dedicated admin
   page yet.
6. **Alerts are in-memory** (bounded 200) in addition to structured logs. Ship
   `earn_alert` to the log pipeline for retention and paging.
7. **Rate limiting is per client IP**, not per user. Consider a user-keyed limiter
   in addition once the beta allowlist is live.
8. **Beta default:** without `EARN_BETA_ALLOWLIST`, non-production is open. In
   production Earn stays closed unless `EARN_BETA_OPEN=true`. Verify during
   deploy.
9. **Protocol risk is external.** Aave, Morpho, Jupiter and Blend audits are
   assumed; NexusPay has not audited them. Caps are the mitigation.

## 9. Sign-off

| Area | Result |
| --- | --- |
| AuthN/AuthZ | Pass |
| Input validation | Pass |
| Idempotency / ledger | Pass |
| Allowlist integrity | Pass (tested) |
| Kill switches | Pass (tested) |
| Secrets handling | Pass |
| Dependency audit | **Fail — 2 critical / 45 high** |
| Canary | **Not run** |
| Compliance | **Pending** |
