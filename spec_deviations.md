# Spec Deviations and Simplifications

- Protocol support is intentionally x402 v1 only: the resource server uses the v1 JSON 402 body, `X-PAYMENT` request header, `X-PAYMENT-RESPONSE` settlement header, `maxAmountRequired`, and `base-sepolia` network name. The facilitator rejects x402 v2 and does not advertise it.
- The implementation is restricted to Circle USDC on Base Sepolia and EIP-3009 `TransferWithAuthorization`; it does not support other assets, chains, schemes, or settlement extensions.
- As requested by the task brief and x402 v1 exact EVM flow, authorization values greater than `maxAmountRequired` are accepted. The demo pays exactly the advertised amount.
- Verification reads current on-chain authorization state and payer balance for every request, including the verification immediately before settlement, and simulates the signed transfer. An independent on-chain transfer can still race between those checks and transaction inclusion.
- Nonce reservations, settled-nonce tracking, and pending transaction hashes are in-memory and process-local. A pending hash is checked for a receipt before any retry can rebroadcast, but state is lost on restart and is not coordinated across replicas.
- In-memory nonce reservations and used-nonce tracking have no expiry or size bound. Authorization-window checks rely on host-clock accuracy and do not reserve a separate margin for transaction inclusion.
- Settlement waits for one confirmation. Transaction replacement and a deeper finality policy are not implemented.
- The resource server does not persist a fulfillment/idempotency record. If settlement succeeds but the response is lost, a client retry cannot replay a stored successful response and will encounter the consumed authorization.
- The facilitator key is supplied through an environment variable, and the demo's throwaway payer/facilitator keys are stored in ignored `.demo-keys.json` with mode `0600`. HSM/KMS custody, rate limiting, request authentication, and abuse monitoring are outside scope.
- The project uses ethers `6.17.0` for EIP-712, ABI, and JSON-RPC operations rather than implementing cryptography and RPC handling with Node.js built-ins.
- Testnet funding is external. The existing wallets were funded earlier by Circle's public testnet faucet (20 USDC) and OpenFaucet (0.01 ETH; funding transaction `0xf6382d4c64b23f772f4b73212f0b82600abbfc421f57f43cc4385a842640f482`). The fresh demo reused those wallets and needed no new funding.

## Fresh Base Sepolia Demo

Transaction `0x560b87210518f6e5dd1f1c74677e9955a068336fe7131bb98d685b8b4dd76a57` was independently retrieved from Base Sepolia chain ID `84532`. It was mined in block `70175732` with receipt status `0x1`; the call was `transferWithAuthorization` for 1,000 atomic USDC from payer `0xDFbdEAB67E4adAeadb8C362570740ab7060C99b0` to `0x6576513A5B66E4Bce39856BCc80a3Bc51F48930B`. The receipt contains matching `AuthorizationUsed` and `Transfer` events. Its authorization nonce is recorded in `demo_transcript.txt`. See `runs.json` for the portable commands and verification results.
