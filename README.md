# Base Sepolia x402 facilitator reference

A small reference implementation of the x402 `exact` EVM payment flow using Circle USDC's EIP-3009 `transferWithAuthorization`. It is intended for learning and testnet experiments. It is not production payment infrastructure.

Maintainer credit: `xiaozhi-ops`.

The chain ID is fixed to Base Sepolia (`84532`) in code. The configured RPC is checked at startup and for each verification. Payment requirements are restricted to Base Sepolia USDC at `0x036CbD53842c5426634e7929541eC2318f3dCF7e`. The service reads the token's EIP-712 `name` and `version` from the deployed Circle contract and requires `USDC` / `2`.

## What is implemented

- `GET /supported` advertises only x402 v1 `exact` on Base Sepolia.
- `POST /verify` checks the complete v1 payment envelope, EIP-3009 EIP-712 signature and recovered payer, authorization time window, payee, USDC contract, required amount, payer balance, Base Sepolia network guard, current on-chain `authorizationState`, an in-process nonce reservation, and a simulated `transferWithAuthorization` call. State and balance are re-read on every verification, including immediately before settlement.
- `POST /settle` submits `transferWithAuthorization` from the facilitator wallet, waits for one confirmation, and retains/reconciles a broadcast transaction hash while its receipt is pending. After asynchronous verification it re-reads the reservation and reconciles any hash another request installed before it can broadcast.
- The toy resource server returns the complete v1 JSON 402 response from `GET /paid`. A Base64 JSON `X-PAYMENT` retry is sent to `/verify`, then `/settle`; content is released only after a successful settlement, with Base64 JSON in `X-PAYMENT-RESPONSE`. Ordinary settlement failures use the v1 402 response and failure header; pending and upstream-error extensions are documented below.
- The demo client generates or reuses local throwaway keys, signs the typed authorization, and runs the full HTTP exchange against local servers connected to Base Sepolia.

This small example implements the x402 v1 HTTP transport and EIP-3009 `exact` flow in the [x402 EVM exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md) and Circle's [USDC contract address list](https://developers.circle.com/stablecoins/usdc-contract-addresses). It intentionally supports v1 only: the challenge is a JSON body, the payment request uses `X-PAYMENT`, the settlement response uses `X-PAYMENT-RESPONSE`, and the network identifier is `base-sepolia`. It does not implement or advertise x402 v2. The retained response extensions and transport differences are listed in [Spec deviations and simplifications](#spec-deviations-and-simplifications).

## Run

Use Node.js 22. Install the single runtime dependency and run the tests:

```sh
npm install
npm test
```

Run the live demo after obtaining test funds:

```sh
npm run demo
```

The demo writes `.demo-keys.json` with mode `0600` so it can resume after faucet funding. This file is ignored by git. It never prints or commits the private keys. To use your own throwaway keys, set `DEMO_PAYER_PRIVATE_KEY` and `DEMO_FACILITATOR_PRIVATE_KEY` in the environment. The payer needs at least 1,000 atomic units of Base Sepolia USDC, and the facilitator needs Base Sepolia ETH to submit settlement. The payer signs off-chain and does not need ETH.

The Base Sepolia RPC defaults to `https://sepolia.base.org`; override it with `BASE_SEPOLIA_RPC_URL` if needed. For USDC, use the [Circle testnet faucet](https://faucet.circle.com/) and select Base Sepolia. For test ETH, Base documents the [CDP faucet](https://portal.cdp.coinbase.com/onchain-tools/faucet), [Alchemy faucet](https://www.alchemy.com/faucets/base-sepolia), [QuickNode faucet](https://faucet.quicknode.com/base/sepolia), and [other Base Sepolia funding options](https://docs.base.org/get-started/get-funds). Coinbase's programmatic faucet requires a CDP account, API key, and wallet secret, as described in its [faucet quickstart](https://docs.cdp.coinbase.com/faucets/introduction/quickstart).

The checked-in `demo_transcript.txt` records a fresh successful live Base Sepolia payment and settlement. Transaction `0xb89128fab9a2c1738fec6d97197187e28fbbaaa37d0a8b92a0d1c55aea101293` was independently retrieved and decoded from block `70223587`, with receipt status `0x1`, a `transferWithAuthorization` call for 1,000 atomic USDC, and matching `AuthorizationUsed` and `Transfer` events. Faucet funding details and run results are listed in [`spec_deviations.md`](./spec_deviations.md) and [`runs.json`](./runs.json).

## Production hardening gaps

- The private key is provided as an environment variable and is not protected by an HSM, KMS, or remote signer.
- Nonce reservations and settled-nonce tracking are in memory, have no expiry or size bound, are lost on restart, and are not shared across replicas.
- There is no rate limiting, request authentication, abuse monitoring, or per-customer policy.
- The HTTP example has no TLS termination, origin controls, or request quotas.
- RPC reliability, confirmation depth, and transaction replacement are intentionally minimal. Broadcast hashes and pending receipts are reconciled in-process; that state is not durable or shared across replicas.
- Fresh balance and authorization-state reads plus simulation reduce stale-state risk, but another facilitator or independent on-chain use can still race between verification and transaction inclusion. Authorization-window checks rely on the host clock and do not reserve a separate settlement-time margin.
- The toy resource server pays before returning the response and has no durable fulfillment/idempotency record for a client retry after settlement.
- The implementation supports x402 v1, one token, one network, and EIP-3009. Other x402 versions, schemes, assets, chains, and settlement extensions are outside scope.

## Spec deviations and simplifications

- The implementation is x402 v1 only. It uses the task-requested `X-PAYMENT` request header and `maxAmountRequired` requirement shape; x402 v2 headers, requirements, and payloads are not implemented or advertised.
- Facilitator verification and settlement failure bodies include the v1-required `payer` field. A syntactically valid `authorization.from` is canonicalized and echoed on failure; if no valid address can be identified, `payer` is the empty string. The local `invalidReason`, `invalidMessage`, and `errorMessage` fields and error codes such as `replayed_nonce` and `simulation_failed` are implementation extensions.
- An ordinary HTTP 400 settlement rejection is translated by the resource server to v1 HTTP 402 with the v1 JSON requirements body and an `X-PAYMENT-RESPONSE` header containing `success:false`, `errorReason`, `transaction:""`, `network`, and `payer`. Verification rejection has no settlement response header because settlement was not attempted.
- Pending settlement remains a local extension: `/settle` returns HTTP 200 with `success:false`, `errorReason:"settlement_pending"`, a non-empty transaction hash, and payer while receipt confirmation is unresolved. The resource server fails closed with HTTP 502 and no `X-PAYMENT-RESPONSE` for this pending result. Unexpected facilitator/upstream failures likewise map to HTTP 502 without that header.
- Nonce reservations, settled-nonce tracking, and pending transaction hashes are process-local. Pending receipts are reconciled before a retry can broadcast, but this state is lost on restart and is not shared across replicas.
- The verifier accepts `authorization.value >= maxAmountRequired`, as directed by the task brief. The demo signs the exact requested amount.
- Settlement waits for one confirmation and does not handle transaction replacement or deeper finality policy.
- The resource server has no durable fulfillment record. If settlement succeeds but the client loses the response, a retry will encounter the already-used authorization rather than replaying a stored fulfillment result.
- Facilitator signing uses a throwaway wallet key supplied by environment variable; production key custody, rate limits, request authentication, and abuse monitoring are not implemented.
- The demo uses a locally generated throwaway payer and facilitator keypair, stored only in ignored `.demo-keys.json` with mode `0600`. Testnet funding is external; faucet availability and amounts vary.
- Only Circle USDC on Base Sepolia is supported. Startup checks the deployed token's `USDC` / `2` EIP-712 domain. The latest successful rerun settled 1,000 atomic USDC in block `70223587` (transaction `0xb89128fab9a2c1738fec6d97197187e28fbbaaa37d0a8b92a0d1c55aea101293`); the pre-funded wallets were reused.
