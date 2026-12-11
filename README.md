# Base Sepolia x402 facilitator reference

A small reference implementation of the x402 `exact` EVM payment flow using Circle USDC's EIP-3009 `transferWithAuthorization`. It is intended for learning and testnet experiments. It is not production payment infrastructure.

Maintainer credit: `xiaozhi-ops`.

The chain ID is fixed to Base Sepolia (`84532`) in code. The configured RPC is checked at startup and for each verification. Payment requirements are restricted to Base Sepolia USDC at `0x036CbD53842c5426634e7929541eC2318f3dCF7e`. The service reads the token's EIP-712 `name` and `version` from the deployed Circle contract and requires `USDC` / `2`.

## What is implemented

- `GET /supported` advertises only x402 v1 `exact` on Base Sepolia.
- `POST /verify` checks the complete v1 payment envelope, EIP-3009 EIP-712 signature and recovered payer, authorization time window, payee, USDC contract, required amount, payer balance, Base Sepolia network guard, on-chain `authorizationState`, an in-process nonce reservation, and a simulated `transferWithAuthorization` call.
- `POST /settle` submits `transferWithAuthorization` from the facilitator wallet and waits for one confirmation.
- The toy resource server returns the complete v1 JSON 402 response from `GET /paid`. A Base64 JSON `X-PAYMENT` retry is sent to `/verify`, then `/settle`; a successful response includes Base64 JSON in `X-PAYMENT-RESPONSE`.
- The demo client generates or reuses local throwaway keys, signs the typed authorization, and runs the full HTTP exchange against local servers connected to Base Sepolia.

This small example follows the x402 v1 HTTP transport and EIP-3009 `exact` flow in the [x402 EVM exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md) and Circle's [USDC contract address list](https://developers.circle.com/stablecoins/usdc-contract-addresses). It intentionally supports v1 only: the challenge is a JSON body, the payment request uses `X-PAYMENT`, the settlement response uses `X-PAYMENT-RESPONSE`, and the network identifier is `base-sepolia`. It does not implement or advertise x402 v2.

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

The checked-in `demo_transcript.txt` records a successful live Base Sepolia payment and settlement. The settlement transaction `0x34aad17e5c19e3b3bac0d690257876b650adb53b34ec3b63a8e040d427b931ce` was mined in block `70145067` with status `0x1`. Faucet funding details and the run status are listed in [`spec_deviations.md`](./spec_deviations.md) and [`runs.json`](./runs.json).

## Production hardening gaps

- The private key is provided as an environment variable and is not protected by an HSM, KMS, or remote signer.
- Nonce reservations and settled-nonce tracking are in memory. They are lost on restart and are not shared across replicas.
- There is no rate limiting, request authentication, abuse monitoring, or per-customer policy.
- The HTTP example has no TLS termination, origin controls, or request quotas.
- RPC reliability, confirmation depth, and transaction replacement are intentionally minimal. Broadcast hashes and pending receipts are reconciled in-process; that state is not durable or shared across replicas.
- Verification uses an RPC read for balance and authorization state; settlement can still race with another facilitator or an independent on-chain use of the authorization.
- The toy resource server pays before returning the response and has no durable fulfillment/idempotency record for a client retry after settlement.
- The implementation supports one token, one network, EIP-3009, and the task's v1-style resource-server header. Other x402 versions, schemes, assets, chains, and settlement extensions are outside scope.

## Spec deviations and simplifications

- The implementation is x402 v1 only. It uses the task-requested `X-PAYMENT` request header and `maxAmountRequired` requirement shape; x402 v2 headers, requirements, and payloads are not implemented or advertised.
- The verifier follows the task brief's `authorization.value >= required amount` rule. The demo itself signs exactly the advertised amount.
- The replay cache is process-local and held only for the lifetime of the process. On-chain `authorizationState` remains the durable source after settlement.
- Settlement waits for one confirmation and can reconcile a pending transaction receipt only within the current process.
- The demo's faucet funding is performed outside the program. It records both throwaway wallet addresses so they can be funded and re-used; faucet amounts and availability depend on the faucet at run time.
- Only Base Sepolia USDC is supported; startup checks the live Circle contract's `USDC` / `2` EIP-712 domain.
