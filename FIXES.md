# Audit Fixes

1. Verification now refreshes authorization state and payer balance on every request, including immediately before settlement, while retaining the nonce reservation lock.
2. Settlement retains the broadcast hash after receipt-wait timeouts or RPC errors, returns a structured pending result, and reconciles the receipt before any retry can broadcast.
3. The resource server releases paid content only for a successful settlement with a valid transaction hash, matching network, and matching verified payer.
4. `/verify` simulates the actual signed `transferWithAuthorization` call from the facilitator address and rejects simulation failures.
5. The wire contract is strict x402 v1 only. Required payload/request versions, schemes, networks, v1 requirements, 402 body fields, settlement fields, and transfer method are validated; v2 is not advertised.
6. The checked-in suite now covers malformed and wrong-network requests, future/expired windows, underpayment, chain guards, simulation failures, settlement argument mapping and confirmation, sequential/concurrent replay, pending receipt recovery, and fail-closed HTTP behavior.
7. `runs.json` records the explicit Node 22 commands and latest run results.
8. README and spec-deviation documentation now match the implementation and disclose process-local state, one-confirmation settlement, overpayment behavior, external funding, and production hardening limits.

## Verification

- `npm test`: 38 passed, 0 failed on Node.js 22.21.0.
- `npm run demo`: successful fresh Base Sepolia settlement using a new authorization nonce.
- Settlement transaction: `0x560b87210518f6e5dd1f1c74677e9955a068336fe7131bb98d685b8b4dd76a57`, block `70175732`, receipt status `0x1`.
- `npm audit --omit=dev`: 0 known vulnerabilities reported.
- Application and test modules passed `node --check`.

Nothing was submitted to BasedAgents.

## Round-2 Re-Audit Fixes

9. Reservation cleanup now preserves a reservation claimed by an active settlement or carrying a pending transaction hash. Regression tests cover verifier failure both before the broadcast hash is available and after it is retained; retries reconcile the original hash without another broadcast. Commit: `c8b280a`.
10. Resource request URL and Host authority parsing now returns a controlled HTTP 400 for malformed input. An isolated child-process regression confirms the process survives and serves a subsequent `/health` request. Commit: `ab38035`.
11. Facilitator `/verify` and `/settle` failure responses now include the required v1 `payer`; a valid authorization address is canonicalized, and an empty string is used when malformed input provides no usable address. Ordinary settlement rejection is returned by the resource server as v1 HTTP 402 with `X-PAYMENT-RESPONSE`. The retained `settlement_pending` extension (facilitator HTTP 200 with `success:false` and a transaction hash, resource HTTP 502 without `X-PAYMENT-RESPONSE`), custom error fields/codes, and other upstream 502 behavior are documented in README and `spec_deviations.md`. Complete response-shape and transport regressions were added. Commit: `03fbaf2`.

### Round-2 Verification

- `npm test`: 45 passed, 0 failed; all 38 pre-existing tests remain passing (Node.js v22.21.0).
- `npm run demo`: fresh Base Sepolia settlement succeeded for 1,000 atomic USDC. Transaction `0x9cf2fc62c07d8d9766f7932d143c0ef1416294d51c268d8200aba92453510250`, block `70203303`, receipt status `0x1`.
- Independent read-only RPC checks confirmed the transaction calldata and matching `AuthorizationUsed` and `Transfer` events.
- JavaScript syntax checks passed; `npm audit --omit=dev` reported 0 vulnerabilities.
- Nothing was submitted to BasedAgents.

## Round-3 Finding 12 Fix

12. After asynchronous verification, settlement re-reads the nonce reservation and reconciles any pending transaction hash installed by another request before taking broadcast ownership. The regression holds settlement A's verification while B broadcasts and times out, then verifies A returns the original pending hash, a later receipt lookup reconciles that same hash successfully, and exactly one broadcast occurred. The existing verifier-cleanup race tests remain in place. Code and regression commit: `0bbd33d`.

### Round-3 Verification

- `npm test`: 46 passed, 0 failed; all 45 pre-existing tests remain passing (Node.js v22.21.0).
- `npm run demo`: fresh Base Sepolia settlement succeeded for 1,000 atomic USDC. Transaction `0xb89128fab9a2c1738fec6d97197187e28fbbaaa37d0a8b92a0d1c55aea101293`, block `70223587`, receipt status `0x1`.
- Independent RPC verification confirmed the `transferWithAuthorization` calldata and matching `AuthorizationUsed` and `Transfer` events.
- Nothing was submitted to BasedAgents.
