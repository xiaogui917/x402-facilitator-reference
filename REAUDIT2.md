# Final independent re-audit: Base Sepolia x402 facilitator

**Verdict: FIX-FIRST**

Date: 2026-12-11. Auditor: gpt-6.1-sol.

Reviewed revision: `8dd2aa03af4e81d8f4156ff150ac52aebfcd3563`.

The 45 checked-in tests pass. The exact reproductions for findings 9–11 now
pass, and the fresh on-chain payment matches the transcript. A different
concurrent-settlement interleaving still broadcasts twice and overwrites the
original pending hash. **Finding 12 blocks submission.** It also reproduces
against the pre-round-2 source; it is newly discovered, not introduced by the
round-2 changes.

Scope: the final brief, previous briefs and audit reports, `FIXES.md`, all 15
pre-existing tracked files, the round-2 diff, independent local probes, and
read-only Base Sepolia RPC verification. Application files, checked-in tests,
dependencies, and existing evidence were not edited. Probe scripts and their
outputs were kept outside the checkout. No live payment was initiated, the demo
was not rerun, and nothing was submitted to BasedAgents. This audit commits
only `REAUDIT2.md`.

## Independently executed checks

All executable checks used Node.js **v22.21.0**, npm **10.9.4**, and the installed
locked dependency **ethers 6.17.0**.

| Check | Result |
| --- | --- |
| `npm test` | **45 passed, 0 failed**, no skipped/cancelled tests, exit 0. Includes both new verifier-cleanup races, child-process Host survival, and response/transport regressions. |
| Supplemental `node:test` probes | **8 passed, 2 failed**, exit 1. Both failures assert one broadcast for finding 12: one core probe and one signed HTTP `/settle` probe. The passing probes independently cover findings 9–11 and signed local HTTP success/replay. |
| Finding-12 attribution against `be80bab:facilitator.mjs` | **Both probes fail identically**, proving this race predates round 2. The historical module was extracted outside the checkout. |
| `node --check` on all three application modules and both test modules | Passed. |
| `npm audit --omit=dev` | **0 known vulnerabilities**, exit 0. |
| `npm ls --omit=dev` | **ethers 6.17.0**, exit 0. |
| Read-only public RPC, ABI, transaction/signature, and transcript checks | Passed; transaction, receipt, block, domain, authorization, events, and run record match as detailed below. |
| Credential checks | No secrets found in the reviewed tracked files. Neither actual demo private key occurs in the 15 tracked files or 55 reachable historical Git blobs inspected before this report. |

The supplemental failures are strict assertions of required behavior, not
passing characterization tests. They reproduce the same defect through two
interfaces. The clean repository suite does not cover that interleaving.

## Disposition of findings 9–11

### 9. RESOLVED — Failed verifier cleanup preserves settlement ownership

Fix: `c8b280a`. References: `facilitator.mjs:307-315`,
`test/facilitator.test.mjs:410`, `test/facilitator.test.mjs:467`.

Cleanup now requires the creator's reservation still to be the mapped object,
with neither `settling` nor `pendingTransaction` set. There is no asynchronous
gap between those checks and deletion.

I independently repeated the precise `REAUDIT.md` scenario using a real signed
authorization and mocked RPC: hold creator verification A in simulation; let B
settle and encounter an actual ethers `makeError(..., 'TIMEOUT')` with no
`transactionHash`; then reject A's simulation. The reservation remains present
with B's original hash. A retry queries that hash and returns pending; a later
successful receipt reconciles the same hash. Observed:

```text
retainedAfterVerifierFailure = 1
broadcasts = 1
receipt lookups = [originalHash, originalHash]
reconciled transaction = originalHash
```

A separate probe rejected A before B's signing call returned a hash. The active
reservation and `settling` lock survived; a concurrent attempt was rejected as
`settlement_in_progress`. After B returned its hash, reconciliation succeeded
with exactly one broadcast.

The particular cleanup/deletion defect is fixed. This does not close the wider
pending/rebroadcast concern from original finding 2: finding 12 exposes a
different path that bypasses reconciliation without deleting the reservation.

### 10. RESOLVED — Malformed Host is a controlled error and the process survives

Fix: `ab38035`. References: `resource-server.mjs:95-106`,
`test/http.test.mjs:62`.

Request URL and resource URL construction are now inside a request-level error
handler. In an independent Node child process, `GET /paid` with `Host: [`
returned HTTP **400** and:

```json
{"error":"invalid_request_url","message":"Request URL or Host header is invalid."}
```

The same child subsequently served a normal `/paid` challenge with HTTP **402**
and the correct resource URL, then `/health` with HTTP **200** and
`{"ok":true}`. I also exercised `[::1`, `localhost:65536`, `bad host`, and `%` as
Host values; each returned the controlled 400 and left the child responsive.
The child remained running until intentional audit cleanup.

### 11. RESOLVED for the documented v1 surface — Payer and failure transport

Fix: `03fbaf2`. References: `facilitator.mjs:459-463`,
`facilitator.mjs:497-514`, `resource-server.mjs:131-172`,
`README.md:54-56`, `spec_deviations.md:4-6`.

Using the actual core and HTTP server, I sent a genuinely signed authorization
whose mocked on-chain nonce was already used. `/verify` and `/settle` both
returned HTTP 400 and the correct canonical payer. The settlement response was:

```json
{
  "success": false,
  "errorReason": "replayed_nonce",
  "errorMessage": "The USDC contract reports that this authorization nonce was used.",
  "transaction": "",
  "network": "base-sepolia",
  "payer": "<canonical signed payer>"
}
```

Independent malformed-input probes covered invalid JSON, null, arrays, primitive
outer envelopes, missing version/payload fields, and missing, non-string, or
invalid payer addresses. Both endpoints returned controlled HTTP 400 responses
with their complete failure fields and string `payer`. A valid lowercase
`authorization.from` was canonicalized; unusable/missing addresses produced
`payer: ""`. Both documents define this fallback. For invalid signatures, the
address is explicitly an echo of the supplied address, not an authenticated
identity claim.

An integrated resource/facilitator probe changed nonce state after verification
and before settlement. The resource returned **402**, the v1 requirements JSON,
and a Base64 `X-PAYMENT-RESPONSE` containing all five failure fields, including
the established payer and empty transaction. No paid content was returned.
Verification rejection returned 402 without a settlement header, as documented.

The retained extensions are expressly described in both documents:

- Pending `/settle`: HTTP 200, `success:false`, `settlement_pending`, a nonempty
  transaction hash, and payer.
- Resource response to that pending result: HTTP 502, no paid content, and no
  `X-PAYMENT-RESPONSE`. An integrated probe confirmed this behavior.
- Unexpected facilitator/upstream errors: HTTP 502 without that header; custom
  error fields/codes and the malformed-payer fallback are disclosed.

These are declared local conventions rather than an unqualified claim of strict
v1 compatibility. The new response handling preserves fail-closed fulfillment;
the signed local HTTP success and subsequent replay probes also passed.

## New numbered finding

### 12. HIGH — A settlement resuming from verification can overwrite another request's pending hash and broadcast twice

**Newly discovered residual blocker; also present before round 2.**

References: `facilitator.mjs:326-343`, `facilitator.mjs:348-359`,
`facilitator.mjs:377-387`. The published guarantee is at `README.md:57` and
`spec_deviations.md:10`.

`settle()` checks `pendingTransaction` before awaiting `verify()`. After that
await, it retrieves the reservation again but checks only whether it exists or
is currently settling. Another request can have installed a pending hash and
released its active lock during that await. The resumed request then broadcasts
again and overwrites the retained hash.

**Deterministic reproduction, with the identical valid signed payment in A and
B, unused nonce, sufficient balance, and successful simulations:**

1. Start **settlement A**, allowing its internal verification to reserve the
   nonce. Hold A's simulation unresolved.
2. Start settlement B. Its fresh verification succeeds on the shared
   reservation, and it broadcasts transaction H1.
3. B's receipt wait throws an ethers `TIMEOUT` without a hash on the error. B
   correctly returns `settlement_pending(H1)`, retains H1, and clears only the
   active `settling` flag. No receipt is available yet.
4. Resolve A's delayed simulation **successfully**. A resumes after
   `await this.verify(...)`, sees `settling === false`, and broadcasts H2.
5. A records H2 over H1 and returns pending. A subsequent ordinary retry looks
   up H2; the original H1 is no longer reconciled.

Both the direct core probe and two real HTTP `POST /settle` requests produced:

```text
successful transfer-submission calls = 2 (expected 1)
B response = HTTP 200, settlement_pending, H1
A response = HTTP 200, settlement_pending, H2
stored pending hash = H2
receipt lookups before H2 broadcast = []
subsequent retry receipt lookups = [H2]
```

The mocked signer returned a distinct valid hash for each submission. These are
two calls to `transferWithAuthorization`, not duplicate log messages. Neither
request supplied a different payment, malformed signature, or different digest.
No reservation deletion is needed, so the finding-9 cleanup guards cannot stop
this path. Receipt-wait RPC errors are also caught as pending by the same code;
the race does not require transaction confirmation or restart.

USDC still prevents two successful transfers using one authorization nonce. The
impact is duplicate broadcasts/gas exposure and loss of the original settlement
reconciliation, not a demonstrated double token spend. This is an ordinary
single-process concurrency defect, outside the documented restart/replica limits.

**Required:** after asynchronous verification and before taking broadcast
ownership, re-read and honor any pending transaction installed by another
request. Return/reconcile that original hash rather than submitting again. Add
a durable regression for this successful delayed-verification interleaving,
including original-hash reconciliation after a receipt becomes available and
an exact one-broadcast assertion. Preserve the existing cleanup-race tests.

Attribution was checked by extracting `be80bab:facilitator.mjs` outside the
checkout and rerunning both probes. Both failed identically. No additional
blocker specifically introduced by round 2 was demonstrated; finding 12 remains
a blocker in the final reviewed revision regardless of its introduction date.
Original findings 2, 6, and 8 therefore remain incomplete with respect to this
pending-state guarantee, its regression coverage, and the corresponding claim.

## Independent verification of the fresh live demo

Read-only calls to Base's documented public RPC, `https://sepolia.base.org`,
retrieved the transaction, receipt, block, token metadata, domain separator, and
current authorization state. The contract address was checked against Circle's
current Base Sepolia USDC listing.

| Field | Independently verified value |
| --- | --- |
| Transaction | `0x9cf2fc62c07d8d9766f7932d143c0ef1416294d51c268d8200aba92453510250` |
| RPC and signed transaction chain ID | `84532` |
| Block / receipt status | `70203303` / `0x1` |
| Block hash | `0xdd0c8f85a911515da378d7ec24dfc7afbaa763e29166cb3f637c1bf3f882db5d` |
| Facilitator sender | `0xb460DeE479B785a081921F9A892883dB6FdE3d20` |
| Target token | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| Decoded method | `transferWithAuthorization` |
| Payer | `0xDFbdEAB67E4adAeadb8C362570740ab7060C99b0` |
| Recipient | `0x0a26A66b039Dc42c173D5364BAeC3f61F961Cbc5` |
| Amount | `1000` atomic USDC, or `0.001 USDC` |
| Authorization nonce | `0x63b06e135ccf164c15325864e75365a54b7ac17a2361b9091466ade628c38c2c` |
| Authorization window / block timestamp | `1796962514 < 1796962529 < 1796962579` |
| Token name / version / decimals | `USDC` / `2` / `6` |
| `DOMAIN_SEPARATOR()` | `0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818` |

The token-emitted `AuthorizationUsed` and `Transfer` events match the payer,
nonce, recipient, and exact amount. The authorization currently reports used.
I independently recomputed the EIP-712 domain separator and recovered the payer
from the calldata's signature words. I also reconstructed the signed EIP-1559
transaction, recomputed its hash, and recovered the facilitator sender. All
assertions passed.

The decoded payment matches `demo_transcript.txt:2-8`; the demo output in
`runs.json` is identical to the transcript. This establishes the successful
on-chain payment. Historical HTTP status lines are recorded evidence; the
independent signed local HTTP probes separately exercise the current servers
with mocked chain execution.

## Credential and change hygiene

No `.env`, demo-key file, or key store is tracked. `.demo-keys.json` is ignored,
mode **0600**, and absent from Git history. Its two private-key values were
compared in memory against the reviewed tracked files and all 55 historical
blobs without printing them; there were no matches. Credential-literal, private
key, token, and URL-password checks plus manual inspection found no other
secrets. Public addresses, transaction/domain hashes, and authorization nonces
in the evidence are public data.

Only this report is included in the audit commit. All existing tracked files
and unrelated untracked briefs, logs, and scripts remain untouched.

Standards consulted: [x402 v1 core, sections 5.3 and 7](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v1.md),
[v1 HTTP transport](https://github.com/x402-foundation/x402/blob/main/specs/transports-v1/http.md),
[Base network details](https://docs.base.org/base-chain/quickstart/connecting-to-base),
and [Circle USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses).
