# Final focused re-audit: round-3 settlement fix

**Verdict: READY-TO-SUBMIT**

Date: 2026-12-11. Auditor: gpt-6.1-sol.

Reviewed revision: `6f1ff43d691a6a3e9a22b879cfa4cad43248b20c`.
Finding-12 fix: `0bbd33d`. Prior report: `REAUDIT2.md`.

Finding 12 is resolved: an independently reproduced delayed-verification
interleave, exercised through both the core and concurrent HTTP `/settle`
requests, retains and reconciles the original broadcast hash with exactly one
submission. All **46 checked-in tests pass**. Findings 9–11 remain resolved,
the specified demo transaction matches the transcript, and no new blocker was
found in the round-3 change.

This verdict covers the documented single-process Base Sepolia reference and
its disclosed v1 extensions. The production limitations already listed in
`README.md:40-63` and `spec_deviations.md` still apply.

## Independently executed verification

Runtime: Node.js **v22.21.0**, npm **10.9.4**, installed locked dependency
**ethers 6.17.0**. No dependencies were installed or changed.

| Check | Result |
| --- | --- |
| `npm test` with Node 22 on `PATH` | **46 passed, 0 failed**, no skipped/cancelled tests, exit 0. Includes the new finding-12 regression and both existing finding-9 cleanup races. |
| Independent supplemental `node:test` probes | **14 passed, 0 failed**, exit 0. Genuine EIP-712 signatures, mocked chain execution, actual core and HTTP servers; details below. |
| Same two finding-12 probes against pre-fix `6c9f8c9:facilitator.mjs` | **Both fail as expected**, exit 1: two submissions, A returns H2, and no original-hash receipt lookup. The historical module was extracted outside the checkout; only its dependency import path was adapted. |
| `node --check` on all three application and both test modules | Passed. |
| `npm audit --omit=dev` / `npm ls --omit=dev` | **0 known vulnerabilities** / **ethers 6.17.0**, both exit 0. |
| Read-only Base Sepolia RPC, ABI, signature, and transcript assertions | Passed, including the block, receipt, authorization, domain, token events, reconstructed transaction hash, and both recovered signers. |
| Credential and file-integrity checks | No secrets found in the deliverable. Both actual demo keys are absent from reviewed content and all **64** reachable historical blobs examined before this report's commit. Pre-existing tracked files remain unchanged. |

Supplemental probes and RPC evidence were kept in
`/tmp/opencode/basedagents-reaudit3/`, outside the repository. The audit did not
rerun the live demo or initiate any on-chain payment.

## Finding 12: RESOLVED

References: `facilitator.mjs:338-349`, `facilitator.mjs:409-439`,
`test/facilitator.test.mjs:527-584`, `FIXES.md:36-45`.

After `await this.verify(...)`, settlement re-reads the reservation. A missing
reservation is rejected; an existing `pendingTransaction` goes to
`reconcilePendingSettlement` before broadcast ownership can be acquired. That
helper also respects an active `settling` lock. There is no asynchronous gap
between the final state checks and setting the broadcast lock.

I independently repeated the exact finding-12 interleave with the same valid
signed authorization in A and B, an unused nonce, sufficient balance, and a
signer mock that would return distinct hashes for separate submissions:

1. Start settlement A and hold its first transfer simulation unresolved, after
   verification has created the reservation.
2. Let settlement B verify and submit H1. Its receipt wait throws a real ethers
   `makeError(..., 'TIMEOUT')` with no `transactionHash` on the error.
3. Confirm B returns `settlement_pending(H1)`, retains H1, and releases its
   active lock.
4. Resolve A's delayed verification successfully. A queries H1, returns pending
   with H1, and leaves H1 in the reservation. It makes no second submission.
5. Make H1's successful receipt available. A subsequent settlement retry queries
   H1 again, returns success for H1, removes the reservation, and records the
   used nonce. A further retry is rejected as replayed.

Both the direct core and two actual HTTP `POST /settle` requests produced:

```text
B response                    = settlement_pending(H1)
A response after verification = settlement_pending(H1)
stored pending hash           = H1
receipt lookup sequence       = [H1, H1]
successful reconciliation     = success(H1)
transfer-submission calls     = 1
```

Both pending HTTP responses were HTTP 200, as documented. The later successful
HTTP reconciliation was also 200; the subsequent replay returned 400.

The negative control reproduced the original bug through both interfaces:
`broadcasts=2`, B returned H1, A returned H2, and receipt lookups were empty.
Thus the independent probes distinguish the fixed behavior from the defect.

Five additional boundary probes passed: a successful H1 receipt already
available when A resumes; a receipt RPC error followed by recovery of H1; a
reverted H1 receipt producing `settlement_failed` without another submission;
A resuming while B's original receipt wait is active; and A resuming while
another request holds the H1 reconciliation lock. Each preserves the expected
ownership/failure behavior and makes exactly one submission.

The checked-in regression explicitly tests original-hash retention, both
receipt lookups, later successful reconciliation, and exactly one submission.
The prior cleanup-race tests remain present and pass. The residual objections
to the pending-state guarantee and its coverage in `REAUDIT2.md` are closed
for this interleave.

## Findings 9–11 remain resolved

| Finding | Fresh independent evidence |
| --- | --- |
| **9 — Failed verifier cleanup** | Both original race stages passed: reject A's delayed simulation before B receives its hash, and after B retains its pending hash. Before the hash, the reservation and active lock survive and a concurrent attempt is rejected. After the hash, H1 survives. In both cases, retries query `[H1, H1]`, reconcile H1 successfully, and total submissions remain one. Cleanup guards at `facilitator.mjs:307-315` are unchanged by round 3. |
| **10 — Malformed Host process crash** | An independent resource-server child returned controlled HTTP 400 errors for `[`, `[::1`, `localhost:65536`, `bad host`, and `%`. The same child subsequently served a normal `/paid` challenge with HTTP 402 and the correct resource URL, then `/health` with HTTP 200 and `{"ok":true}`. It remained alive until intentional cleanup. `resource-server.mjs:95-106` is unchanged. |
| **11 — v1 payer and failure transport** | Actual signed `/verify` and `/settle` requests with an already-used nonce returned HTTP 400, `replayed_nonce`, canonical payer, and all failure fields. Malformed JSON/envelopes and unusable payer values returned controlled 400 responses with string `payer`; lowercase valid addresses were canonicalized. Integrated signed resource/facilitator probes confirmed success with the settlement header, ordinary rejection as v1 HTTP 402 with all five failure-header fields and no content, and pending as HTTP 502 without the settlement header or content. Response code and documented extensions are unchanged. |

## Independent demo verification

Read-only requests to Base's documented public RPC,
`https://sepolia.base.org`, retrieved the transaction, receipt, block, and token
state. Circle's current contract list independently identifies the target as
Base Sepolia USDC. A Python HTTP attempt returned 403; Node fetch successfully
retrieved the RPC data and was used for all final assertions.

| Field | Independently verified value |
| --- | --- |
| Transaction | `0xb89128fab9a2c1738fec6d97197187e28fbbaaa37d0a8b92a0d1c55aea101293` |
| RPC and signed transaction chain ID | `84532` |
| Block / receipt status | `70223587` / `0x1` |
| Block hash | `0x645c92484f75682d48da4e1164fede1137fb1b00a9c9b0c0fc2e84366d36c9c8` |
| Facilitator sender | `0xb460DeE479B785a081921F9A892883dB6FdE3d20` |
| Target token / decoded method | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` / `transferWithAuthorization` |
| Payer | `0xDFbdEAB67E4adAeadb8C362570740ab7060C99b0` |
| Recipient | `0x20CC6145B569Bd9445717FA85a6E2670Ab99f4b6` |
| Amount | `1000` atomic USDC = `0.001 USDC` |
| Authorization nonce | `0x38b98fc819a67ecca255b8de3d696da1b559babc861726f84a2e41fd167c1440` |
| Authorization window / block timestamp | `1796966571 < 1796966586 < 1796966636` |
| Token name / version / decimals at the demo block | `USDC` / `2` / `6` |
| `DOMAIN_SEPARATOR()` | `0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818` |

The receipt's token-emitted `AuthorizationUsed` and `Transfer` events match the
payer, nonce, recipient, and exact amount. Authorization state reports used
both at the demo block and currently. I independently recomputed the EIP-712
domain separator and recovered the payer from the authorization's calldata
signature. Reconstructing the signed EIP-1559 transaction reproduced the stated
transaction hash and recovered the facilitator sender.

Every payment field matches `demo_transcript.txt:2-8`; the demo output in
`runs.json` is identical to the transcript after removing its trailing newline.
The chain establishes the payment and settlement. Historical HTTP status lines
remain recorded evidence; the independent signed local HTTP probes separately
exercise the current servers with mocked chain execution.

## Change and credential hygiene

The round-3 application diff consists only of the post-verification reservation
checks. The test diff adds the delayed-success regression; existing cleanup,
response, and Host handling are preserved. The new reconciliation path uses
the existing receipt and lock handling, whose adjacent states were exercised
above. **No new submission blocker was found.**

The 16 pre-existing tracked files and this report were checked for credential
literals, private-key blocks, service tokens, and passwords in URLs. Public
transaction/domain hashes, authorization nonces, addresses, and dependency
integrity hashes were reviewed as public evidence. No secrets were found.
Both actual demo private keys were compared in memory against the reviewed
files and all 64 reachable historical Git blobs without printing the keys;
there were no matches. `.demo-keys.json` is ignored, mode **0600**, and absent
from Git history. No environment file or key store is tracked.

Only `REAUDIT3.md` is included in this audit commit. Application sources,
checked-in tests, dependency files, prior reports, and demo evidence were not
edited. Existing unrelated untracked files are excluded. Nothing was submitted
to BasedAgents.

References: [Base network details](https://docs.base.org/base-chain/quickstart/connecting-to-base)
and [Circle USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses).
