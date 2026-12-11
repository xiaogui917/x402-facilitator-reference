# Spec Deviations

- The HTTP resource server implements the task's x402 v1-style `X-PAYMENT`, `PAYMENT-REQUIRED`, `PAYMENT-RESPONSE`, and `maxAmountRequired` flow. The verifier also accepts v2-shaped payment requirements/payloads, but the resource server does not emit v2's `PAYMENT-SIGNATURE` request header or v2 response format.
- The facilitator supports only Circle USDC on Base Sepolia and EIP-3009 `TransferWithAuthorization`; no other assets, chains, or payment schemes are implemented.
- As requested in the brief, an authorization value greater than the required amount is accepted. The demo signs the exact requested amount.
- The nonce reservation/replay cache is in memory and process-local. On-chain `authorizationState` is checked before settlement and is authoritative after settlement.
- Settlement waits for one confirmation; replacement transactions, durable pending-state reconciliation, and multi-replica coordination are not implemented.
- Faucet funding is external to the program: Circle's public testnet faucet provided 20 USDC, and OpenFaucet provided 0.01 ETH (tx `0xf6382d4c64b23f772f4b73212f0b82600abbfc421f57f43cc4385a842640f482`). The live Base Sepolia settlement completed in block `70145067` with status `0x1` (tx `0x34aad17e5c19e3b3bac0d690257876b650adb53b34ec3b63a8e040d427b931ce`), transferring 1,000 atomic USDC from payer `0xDFbdEAB67E4adAeadb8C362570740ab7060C99b0` to `0xE06BB13e3c2318CF4A89EbE8714b7531DF30A10E`. See `demo_transcript.txt` and `runs.json` for the successful demo record.
