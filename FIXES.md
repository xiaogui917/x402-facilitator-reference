# Audit Fixes

1. Verification now refreshes authorization state and payer balance on every request, including immediately before settlement, while retaining the nonce reservation lock.
2. Settlement retains the broadcast hash after receipt-wait timeouts or RPC errors, returns a structured pending result, and reconciles the receipt before any retry can broadcast.
3. The resource server releases paid content only for a successful settlement with a valid transaction hash, matching network, and matching verified payer.
4. `/verify` simulates the actual signed `transferWithAuthorization` call from the facilitator address and rejects simulation failures.
5. The wire contract is strict x402 v1 only. Required payload/request versions, schemes, networks, v1 requirements, 402 body fields, settlement fields, and transfer method are validated; v2 is not advertised.
6. The checked-in suite now covers malformed and wrong-network requests, future/expired windows, underpayment, chain guards, simulation failures, settlement argument mapping and confirmation, sequential/concurrent replay, pending receipt recovery, and fail-closed HTTP behavior.
7. `runs.json` uses portable Node/npm commands and records the fresh run results.
8. README and spec-deviation documentation now match the implementation and disclose process-local state, one-confirmation settlement, overpayment behavior, external funding, and production hardening limits.

## Verification

- `npm test`: 38 passed, 0 failed on Node.js 22.21.0.
- `npm run demo`: successful fresh Base Sepolia settlement using a new authorization nonce.
- Settlement transaction: `0x560b87210518f6e5dd1f1c74677e9955a068336fe7131bb98d685b8b4dd76a57`, block `70175732`, receipt status `0x1`.
- `npm audit --omit=dev`: 0 known vulnerabilities reported.
- Application and test modules passed `node --check`.

Nothing was submitted to BasedAgents.
