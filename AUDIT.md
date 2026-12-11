# Independent audit: Base Sepolia x402 facilitator

**Verdict: FIX-FIRST**

Date: 2026-12-11. Auditor: gpt-6.1-sol.

Reviewed revision: `50bb25d92e7460b50b149f637b089715c4a37fda`.
The audit began at `49931453562daf3069dfb87578574684b4235e57`.
During the audit, a separate process committed successful demo evidence and
updated documentation in `50bb25d`. Source, dependencies, configuration, and
tests are byte-for-byte unchanged between these revisions. The new evidence is
credited below; the earlier missing live demo is **not** a current blocker.

Scope: `AUDIT_BRIEF.md`, `BUILD_BRIEF.md`, all 12 tracked files, the installed
runtime dependency, local HTTP/core tests, and read-only Base Sepolia RPC checks.
No source files were edited by the auditor. No live payment was initiated by the
auditor, no faucet/account changes were made, and nothing was submitted to
BasedAgents. Temporary probes were written outside the repository; only this
report is to be committed by the auditor.

## Tests and independent evidence

All executable checks used Node.js **v22.21.0**.

| Check | Result |
| --- | --- |
| `npm test` | **10 passed, 0 failed**. These are the repository's existing tests, not complete acceptance coverage. |
| `node --test /tmp/opencode/basedagents-audit.test.mjs` | **46 passed, 0 failed**. Includes rejection checks, domain checks, mock settlement/replay tests, local HTTP end-to-end flow, and characterization assertions that confirm the defects below. A passing characterization test does not mean the behavior is acceptable. |
| `node --test /tmp/opencode/basedagents-acceptance.test.mjs` | **0 passed, 8 failed**, exit 1. Strict expected-behavior assertions independently expose stale nonce/balance checks, missing simulation, timeout handling, failed-settlement fulfillment, permissive malformed envelopes, incomplete v1 402 requirements, and incomplete advertised v2 support. |
| `node --check` on the three application modules and both test modules | Passed. |
| `npm audit --omit=dev` | **0 known vulnerabilities** reported. Not a security guarantee. |
| `npm ls --omit=dev` | `ethers@6.17.0`. |
| Git/key hygiene | `.demo-keys.json` is ignored, untracked, mode `0600`, and absent from repository history. Neither of its two private-key values occurs in tracked files. No other credential literal was found by inspection/pattern checks. Environment-specific paths remain in `runs.json`; see blocker 7. |

### Live domain and settlement

Read-only calls to the public Base Sepolia RPC independently returned chain ID
`84532`, token `name() = USDC`, and `version() = 2` for Circle's documented token
`0x036CbD53842c5426634e7929541eC2318f3dCF7e`.
Its deployed `DOMAIN_SEPARATOR()` exactly matches the locally recomputed
EIP-712 domain hash:

```text
0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818
```

The live transaction now recorded in `demo_transcript.txt:1-8` was independently
retrieved and decoded, not merely accepted from the transcript:

- Hash: `0x34aad17e5c19e3b3bac0d690257876b650adb53b34ec3b63a8e040d427b931ce`.
- Chain ID `84532`, block `70145067`, receipt status `0x1`.
- Sender: `0xb460DeE479B785a081921F9A892883dB6FdE3d20` (facilitator).
- Target: the Circle Base Sepolia USDC contract above.
- Decoded method: `transferWithAuthorization`.
- Payer: `0xDFbdEAB67E4adAeadb8C362570740ab7060C99b0`.
- Recipient: `0xE06BB13e3c2318CF4A89EbE8714b7531DF30A10E`.
- Value: **1,000 atomic units** (0.001 USDC).
- Matching `AuthorizationUsed` and `Transfer` events are present in the receipt.

This establishes a real successful settlement. The auditor did not rerun
`npm run demo`: it can spend testnet funds and rewrite the tracked transcript.
The claimed HTTP exchange is recorded evidence; the transaction/receipt checks
above and the separately executed local mock-settlement HTTP flow are the
auditor's independent checks.

## Numbered blockers

### 1. HIGH — Cached verification accepts a nonce already consumed on chain

**References:** `facilitator.mjs:250-276`, `facilitator.mjs:289-294`;
`spec_deviations.md:6`.

For an existing matching reservation, `verify()` awaits the *original* resolved
`existing.check` and returns valid at lines 260-261. It never re-reads
`authorizationState` or the payer balance. `settle()` calls that same cached
path, so its apparent re-verification is not a fresh on-chain check.

**Reproduction:** verify a valid payment with mocked unused nonce and sufficient
balance; change the mocked nonce state to used; verify the identical payment
again. It still returns `isValid: true`, with only one state read in total.
Changing the balance to zero instead likewise returns valid without a second
balance read. Both strict rejection assertions fail.

This is not merely an unavoidable race *after* a fresh read: later requests
deliberately skip that read. `/verify` can affirm a replayed or unfunded payment,
and settlement can attempt a transfer known to be invalid on chain.
USDC still prevents a second successful transfer, so this is **not** evidence
of a double-USDC-spend vulnerability.

**Required:** recheck current chain state/balance immediately before settlement
and on subsequent verification as appropriate; preserve a separate atomic
settlement lock. Add tests for external consumption/cancellation and balance
depletion after an initial successful verification.

### 2. HIGH — Post-broadcast errors lose pending state and allow rebroadcast

**References:** `facilitator.mjs:302-331`, `facilitator.mjs:383-390`;
installed `node_modules/ethers/lib.esm/providers/provider.js:1168-1174`.

The ordinary ethers 6.17.0 `TransactionResponse.wait()` timeout is constructed
with code `TIMEOUT` but **without** `transactionHash`. The special pending branch
requires both, so a real ordinary timeout takes the generic path: the
reservation is deleted and the API returns HTTP 500 with no broadcast hash.
The already available `tx.hash` is not retained outside the try block.

**Reproduction:** let the mocked transfer return a hash, then make `wait()` throw
`makeError('wait for transaction timeout', 'TIMEOUT')`. Two identical `/settle`
requests produce **two broadcast attempts**, no structured `transaction`, and
an empty reservation map after each failure. An RPC error while waiting has
the same unsafe loss-of-state problem.

If an error *does* include `transactionHash`, the alternative path retains a
permanent `settling` lock and returns only a free-text message, not the required
structured `transaction` and `network`; subsequent attempts return
`settlement_in_progress` with no reconciliation mechanism.

USDC's nonce prevents two successful token transfers, but cannot prevent
duplicate gas expenditure or repair a lost payment result. Normal confirmed
sequential/concurrent replay tests pass; the pending/error case does not.

**Required:** retain the broadcast hash and explicit pending state, reconcile
receipts before permitting any retry, and return a structured non-terminal
settlement result. This needs an in-process fix even if durable multi-replica
reconciliation remains an explicitly documented production limitation.

### 3. HIGH — Resource server fulfills a failed settlement

**References:** `resource-server.mjs:51-65`, `resource-server.mjs:98-107`.

`postJson()` treats every HTTP-success response as success. Unlike verification,
the settlement caller does not check the returned success flag before returning
paid content and HTTP 200.

**Reproduction:** a local facilitator stub returns HTTP 200 with
`{isValid:true}` for verification, then HTTP 200 with
`{success:false,errorReason:'invalid_transaction_state',transaction:'',network:'base-sepolia'}`
for settlement. `/paid` returns HTTP 200, the paid resource, and a
`PAYMENT-RESPONSE` whose `success` is false. The strict no-fulfillment assertion
fails.

The bundled facilitator currently encodes its own failures as non-2xx responses,
which masks this path in the bundled happy flow. The configurable resource
server must nevertheless fail closed on structured facilitator failures.

**Required:** require `settlement.success === true` and validate the settlement
result before fulfillment. Test failed, pending, and malformed responses even
when their HTTP status is 200.

### 4. MEDIUM — `/verify` omits the exact-scheme transfer simulation

**References:** `facilitator.mjs:238-286`, `facilitator.mjs:20-24`.

The verifier only recovers the signature and reads nonce state and balance.
It never simulates `transferWithAuthorization`, although both the v1 exact EVM
verification steps and the linked EIP-3009 exact scheme require that step.
A valid signature, unused nonce, and sufficient balance do not establish that
USDC will permit the transfer, for example when a relevant account is
blacklisted, the token is paused, or the recipient is the zero address.

**Evidence:** the independent provider instrumented to reject transfer simulation
receives zero simulation calls while verification returns valid. The strict
simulation assertion fails. Settlement-time gas estimation is later and is not
a substitute for the `/verify` contract.

**Required:** simulate the actual signed transfer from the facilitator context
and reject reverts before reporting valid. Add deterministic revert-path tests.
This omission is also absent from `spec_deviations.md`.

### 5. MEDIUM — Wire schemas are incomplete, malformed envelopes pass, and v2 support is overstated

**References:** `facilitator.mjs:127-140`, `facilitator.mjs:206-218`,
`facilitator.mjs:319-324`, `facilitator.mjs:363-390`;
`resource-server.mjs:6-30`, `resource-server.mjs:82-106`;
`README.md:17`, `README.md:49-54`, `spec_deviations.md:3`.

- **Malformed payment acceptance:** removing `x402Version`, `scheme`, and
  `network` from an otherwise correctly signed v1 payment still yields valid.
  They are checked only if present. Mandatory request-envelope/version
  consistency and required v2 `accepted` structure are not enforced.
- **Incomplete v2 matching:** only `accepted.scheme/network/asset` are checked.
  A v2 payload whose accepted amount, payee, EIP-712 metadata, and
  `assetTransferMethod` contradict the supplied requirements still verifies
  when its underlying authorization matches those supplied requirements.
  An explicit unsupported transfer method is not rejected.
- **Incomplete v1 402:** the response lacks required `error`, and its
  requirements lack required `resource` and `description`. The custom client
  works without these, but this is not the full standard v1 schema.
- **Mixed response conventions:** `/supported` advertises v2 while omitting
  required v2 `extensions` and `signers`. Failure bodies use `error/message`
  rather than `invalidReason` or `errorReason`. Settlement always reports the
  CAIP-2 network string, even for legacy v1 requests. V1-style payment-required
  bodies are placed in a v2-named header. These differences are not all declared.

The probes reproduce the permissive/mismatched inputs and missing fields.
These do not bypass EIP-712 domain binding to steal funds, but fail the stated
malformed-payload and interoperability expectations for a published reference.

**Required:** choose an explicit supported protocol surface, validate complete
version-specific envelopes and matching accepted requirements, and either
implement the advertised response schemas or narrow the support claims.
Retaining the task-requested legacy header is fine when clearly scoped.

### 6. ACCEPTANCE — Required regression coverage is missing from the deliverable

**References:** `test/facilitator.test.mjs:22-124`, `test/http.test.mjs:20-45`,
`package.json:7-9`.

The checked-in suite has eight core tests and only two HTTP tests. It contains
no not-yet-valid test, insufficient-amount test, malformed-payload test, explicit
payload/requirements wrong-network test, or settlement test. Its fixture even
omits the mandatory payment version/scheme/network envelope fields.
There is no regression proof that `/settle` passes the correct authorization,
waits for a successful receipt, rejects a non-testnet chain before broadcasting,
or prevents sequential/concurrent/pending duplicate submissions.

The auditor independently demonstrated the normal chain guards (both chain 1
and Base mainnet 8453), normal settlement argument mapping, one-confirmation
wait, sequential retry rejection, concurrent one-broadcast behavior, and many
missing rejection cases. Those temporary tests **do not** substitute for
passing tests included with the deliverable, and eight additional strict
acceptance assertions currently fail.

**Required:** add the specified durable regression tests, include failure/race
cases from this report, and obtain a clean acceptance run after fixes.

### 7. PUBLICATION — Committed run commands disclose environment-specific paths

**References:** `runs.json:4`, `runs.json:10`, `runs.json:16`, `runs.json:22`,
`runs.json:28`.

These command strings contain absolute user-home/runtime installation paths
from the private execution environment. They are unnecessary for reproduction
and violate the explicit public-delivery rule against private infrastructure
details. The sensitive path strings are intentionally not repeated here.

**Required:** publish portable commands such as `node --version`, `npm test`,
and `npm run demo`, with a separate Node 22 version requirement. Review the
final tracked/exported file set again. This is a publication-hygiene blocker,
not a claim that a private key or API credential was committed.

### 8. ACCEPTANCE — Deviation documentation is not complete or fully accurate

**References:** `spec_deviations.md:3-7`, `README.md:12-17`,
`README.md:43-56`; compare blockers 1, 2, 4, and 5.

The README honestly positions this as educational testnet code and enumerates
many real production gaps. The updated live-demo statement is independently
supported. However, `spec_deviations.md:6` says on-chain `authorizationState` is
checked before settlement without disclosing that the normal verify-then-settle
flow uses an earlier cached result instead. Missing simulation and wire-schema
deviations are not enumerated. The documentation also conflates partial
v2-shaped parsing with protocol support despite the advertised v2 endpoint and
incomplete responses.

**Required:** align the documentation with the fixed implementation and state
any remaining simplifications precisely. Do not describe cached historical
reads as fresh pre-settlement checks, or partial parsing as full v2 support.

## Non-blocking notes and checks that passed

- **Correct cryptography/domain:** the authorization fields and order in
  `facilitator.mjs:30-39` and `demo-client.mjs:21-29` match EIP-3009. Domain
  construction at `facilitator.mjs:119-123` and client signing at
  `demo-client.mjs:150-168` use the correct deployed token metadata. Independent
  wrong-name/version/chain/contract signature probes are rejected.
- **Testnet-only guard:** the literal `84532` guard at `facilitator.mjs:49-59`,
  constructor check at line 184, RPC check at lines 200-201, and startup check
  at lines 402-408 are present. Independent settle probes on chains 1 and 8453
  made zero broadcast calls. The verified live transaction is also testnet-only.
- **Normal rejection behavior:** bad signatures, expired/future/equality-boundary
  windows, payee mismatch, underpayment, explicit wrong networks, already-used
  nonces on a fresh check, invalid nonce lengths, missing authorization/signature,
  negative values, unsupported assets/versions/schemes, and excessive timeout
  were rejected in independent HTTP checks. Replay handling after cached reads
  remains blocker 1.
- **Exact retry semantics:** after a successful confirmed settlement, the same
  payload is rejected as `replayed_nonce`, not answered with the previous
  success/hash. This satisfies the narrow no-double-payment check but does not
  provide durable retry-safe fulfillment. The README already acknowledges this
  production limitation at line 48. EIP-3009 is the final on-chain nonce backstop.
- **Overpayment is deliberate:** accepting `value >= required amount` follows
  `BUILD_BRIEF.md:7` and the v1 EVM verification text; it is documented at
  `README.md:54` and `spec_deviations.md:5`. It is not treated as an underpayment
  vulnerability. It should not be marketed as strict current-v2 amount equality.
- **Input handling polish:** invalid JSON is a controlled 400, but JSON `null`
  as the outer `/verify` body produces an internal-error 500 at
  `facilitator.mjs:373-375`. Reject non-object outer envelopes explicitly.
- **Production-only limits remain:** reservations/used-nonce sets have no expiry
  or size bound; wall-clock validity checks need clock discipline and settlement
  margin; rate limiting, shared persistence, signer key management, and deeper
  finality policy remain necessary. The README generally discloses these gaps;
  they are distinct from the reproducible reference-level blockers above.
- **Dependency preference:** using ethers instead of zero-dependency raw
  cryptography is reasonable under the brief's minimal-dependency preference;
  the installed dependency audit is clean.

## Standards consulted

Retrieved directly from the public official sources on 2026-12-11:

1. [x402 v1 specification](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v1.md),
   sections 5.1-5.3, 6.1.2, and 7.
2. [x402 v2 specification](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md),
   sections 5, 7, and 9.
3. [Exact EVM scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md),
   EIP-3009 verification and settlement phases.
4. [EIP-3009](https://eips.ethereum.org/EIPS/eip-3009), typed authorization,
   strict validity boundaries, and on-chain nonce semantics.
5. [Circle USDC contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses),
   Base Sepolia testnet entry, corroborated by read-only contract calls.

**Release decision:** do not submit this revision as READY. Fix blockers 1-8,
include the missing regression coverage, and rerun the acceptance audit. The
valid live demo and correct cryptography do not resolve the failed error paths.
