# Independent re-audit: Base Sepolia x402 facilitator

**Verdict: FIX-FIRST**

Date: 2026-12-11. Auditor: gpt-6.1-sol.

Reviewed revision: `4efde30d82cbe6382b6f8d1f2da00dda020044f9`.

The 38 checked-in tests pass, and the fresh live settlement matches the
transcript. Most original defects have been repaired. Acceptance remains blocked
by a reproducible pending-state deletion race, a new resource-server process
crash, and an incomplete v1 failure response. Findings 9–11 describe these below.

Scope: `REAUDIT_BRIEF.md`, the original audit/build briefs, `AUDIT.md`, `FIXES.md`,
all 14 tracked files, the installed dependency, independent local probes, and
read-only Base Sepolia RPC checks. Source files and checked-in tests were not
edited. Probe scripts were created outside the checkout. No live payment was
initiated, `npm run demo` was not rerun, and nothing was submitted to BasedAgents.
Only this report is committed by the re-auditor.

## Executed verification

The results below use Node.js **v22.21.0** and npm **10.9.4**, with the existing
locked installation of `ethers@6.17.0`.

| Check | Independent result |
| --- | --- |
| `npm test` | **38 passed, 0 failed**, no skipped/cancelled tests, exit 0. |
| Supplemental `node:test` probes, `basedagents-reaudit.test.mjs` | **11 passed, 2 failed**, exit 1. The failures reproduce findings 9 and 11; passing probes cover fresh state/balance, exact simulation arguments, simulation failure, real ethers `TIMEOUT` shape, receipt failure/recovery, mandatory envelope fields, both mainnet guards, wrong EIP-712 domains, settlement payer/network matching, and a signed local HTTP payment/replay flow. |
| Isolated child-process probe, `basedagents-reaudit-host.mjs` | **Failed**, exit 1: one malformed `Host` request terminates the resource-server child, also with exit 1. Finding 10. |
| `node --check` on the three application and two test modules | Passed. |
| `npm audit --omit=dev` | **0 known vulnerabilities** reported, exit 0. |
| `npm ls --omit=dev` | `ethers@6.17.0`, exit 0. |
| Read-only RPC and independent ABI/signature checks | Chain, transaction, receipt, events, domain, payer signature, and transcript assertions passed; details below. |
| Tracked-file and key checks | No credential literals found. Both actual demo private-key values are absent from all 14 tracked files and all 40 historical Git blobs inspected. |

The supplementary probes assert required behavior; their failures are defects,
not passing characterization assertions. Their scripts and RPC result were kept
outside the repository and are not part of this report-only commit. The reviewed
HEAD remained unchanged throughout testing.

## Disposition of the eight original blockers

| Original blocker | Disposition and evidence |
| --- | --- |
| **1. Cached verification accepts a consumed nonce** | **Resolved for fresh verification.** `facilitator.mjs:266-306` reuses only reservation identity, then rereads `authorizationState` and balance and simulates the transfer. `settle()` invokes this verification before a new broadcast (`facilitator.mjs:335`). Tests at `test/facilitator.test.mjs:245-282` cover changed nonce/balance after verification and immediately before settlement. Independent probes confirmed rejection with no broadcast. Reservation ownership still has the separate race in finding 9. |
| **2. Post-broadcast errors lose pending state / permit rebroadcast** | **Partially resolved; OPEN.** `facilitator.mjs:342-429` retains `tx.hash`, returns structured `settlement_pending`, and reconciles receipts. Checked-in timeout/RPC tests (`test/facilitator.test.mjs:424-490`) pass, as do independent tests using an actual ethers `makeError(..., 'TIMEOUT')` without `transactionHash`, successful reconciliation, and reverted receipts. However, overlapping verification can still erase that retained state and permit another broadcast: finding 9. |
| **3. Resource server fulfills failed settlement** | **Resolved.** `resource-server.mjs:63-84` requires `success === true`, a valid hash, matching network, and a payer matching verification before content is released at lines 131-134. All three checked-in HTTP-200 failed/pending/malformed cases pass (`test/http.test.mjs:172-203`). Independent mismatched-network and mismatched-payer probes also return 502 without paid content or a success header. |
| **4. Missing exact transfer simulation** | **Resolved.** `facilitator.mjs:288-312` ABI-encodes the actual authorization and signature and performs `provider.call` against USDC with the facilitator as `from`. Tests at `test/facilitator.test.mjs:400-422` pass. Independent decoding checked all nine call arguments and facilitator context; a simulation revert prevented both verification success and broadcast. |
| **5. Incomplete/malformed wire schemas and overstated v2** | **Partially resolved; OPEN.** Required v1 envelope fields and matching outer/payload versions are enforced (`facilitator.mjs:143-188`, `facilitator.mjs:470-477`). Requirements/domain/transfer-method checks are present at lines 80-140. `/supported` advertises v1 only; the resource server emits a v1 JSON 402 body and uses `X-PAYMENT` / `X-PAYMENT-RESPONSE`. The corresponding core and HTTP regressions pass. Nevertheless, failure responses still omit v1's required `payer`; finding 11. |
| **6. Missing regression coverage** | **Original requested coverage added; further regressions required.** The deliverable now contains 28 core and 10 HTTP tests, and all 38 were run successfully under Node 22. They cover the original rejection cases, chain guards, settlement argument mapping/confirmation, replay/concurrency, timeout/reconciliation, simulation, and fail-closed fulfillment. They do not cover the overlapping-verifier ownership race, malformed-Host process survival, or mandatory payer on failure. Independent tests for all three fail; these must become durable regressions when fixed. |
| **7. Run commands disclose environment-specific paths** | **Resolved for the current delivery commands.** Every `runs.json` command is portable (`runs.json:4`, `runs.json:10`, `runs.json:16`, `runs.json:22`, `runs.json:28`), and Node 22 is specified in `README.md:21` and `package.json`. No private home/runtime installation paths or private infrastructure addresses were found in the current source, README, run records, or deviation document. The historical `AUDIT.md` contains generic temporary probe locations, not private infrastructure credentials. |
| **8. Deviation documentation completeness/accuracy** | **Substantially improved; OPEN pending corrections.** `README.md:40-60` and `spec_deviations.md:3-13` now describe v1-only support, simulation, process-local/unbounded state, restart/replica limitations, one confirmation, replacement/finality limits, fulfillment retries, key custody, ethers, overpayment, and external funding. The live evidence is accurate. But the claimed pending-state guarantee (`README.md:54`, `spec_deviations.md:7`) is false under finding 9, and the remaining v1 failure-schema/transport simplifications in finding 11 are not declared. These cannot be represented as a completed strict v1 fix. |

## Numbered findings

### 9. HIGH — Failed overlapping verification can erase another request's pending transaction

**New regression in the fresh-verification implementation; original blocker 2
remains open.**

References: `facilitator.mjs:267-280`, `facilitator.mjs:307-310`,
`facilitator.mjs:335-356`, `facilitator.mjs:374-384`.

Each matching verification now runs its own asynchronous checks against a shared
reservation. A verifier that originally created the reservation remembers
`existing === undefined`. Its error cleanup checks only that the map still holds
the same object. It does not check whether another request has since acquired
the settlement lock or attached a pending transaction to that object.

**Deterministic reproduction with real signed authorizations and mocked RPC:**

1. Start verification A on a fresh nonce; allow it to create the reservation,
   then hold its simulation call unresolved.
2. Settle the identical payment in request B. B's fresh verification succeeds;
   it uses the same reservation and broadcasts once.
3. Make B's receipt wait throw an ordinary ethers `TIMEOUT` without a hash on
   the error. B correctly returns pending with its transaction hash; the
   reservation map contains one entry.
4. Reject A's delayed simulation with an RPC error. A's cleanup deletes B's
   pending reservation. The map now contains **zero** entries.
5. Retry settlement while the first transaction is still pending, its nonce
   remains unused, and simulation succeeds. The retry performs a **second
   broadcast**, returning a different pending hash. Receipt reconciliation was
   bypassed because the retained entry was deleted.

Observed independent probe: `retainedAfterVerifierFailure = 0`,
`broadcasts = 2`; the strict one-broadcast assertion fails. A verifier failure
can similarly remove the lock while another settlement is still active.

This is in-process state loss during ordinary concurrent requests and RPC
failure, not the documented restart or multi-replica limitation. USDC still
prevents two successful transfers of the same authorization. The consequences
are duplicate broadcast/gas risk and lost settlement reconciliation.

**Required:** separate verification cleanup from settlement ownership, or make
cleanup incapable of removing a reservation that another request has claimed
for settlement/pending recovery. Add overlapping verify/settle regression tests
for errors before and after the broadcast hash becomes available. Preserve and
reconcile the original pending hash on retry.

### 10. HIGH — A malformed Host header crashes the resource-server process

**New blocker introduced while constructing the v1 resource URL.**

References: `resource-server.mjs:95-108`, `resource-server.mjs:118-148`.

The new requirements construction calls
`new URL(request.url, 'http://' + request.headers.host)` outside either error
handler. The HTTP request listener is async, so an exception here becomes an
unhandled rejected promise and terminates Node 22 under its default behavior.

**Independent child-process reproduction:** start `createResourceServer` on
loopback with a valid payee and send an ordinary unauthenticated request:

```http
GET /paid HTTP/1.1
Host: [
Connection: close
```

Node's HTTP parser accepts the header value; URL construction at line 107 throws
`TypeError: Invalid URL`, code `ERR_INVALID_URL`, with base `http://[`. The
client receives `ECONNRESET`, and the resource-server child exits **1**. No
facilitator access or payment is needed. This was isolated in a child process
so the audit runner itself could continue.

**Required:** validate the request authority/resource URL inside a request-level
error handler and return a controlled client error for malformed input. Add a
process-survival regression that sends the bad request, then successfully serves
a subsequent normal request.

### 11. MEDIUM — The claimed strict v1 failure contract remains incomplete

**Remaining protocol defect; original blocker 5 is not fully closed.**

References: `facilitator.mjs:487-502`, `test/http.test.mjs:82-105`,
`resource-server.mjs:63-72`, `resource-server.mjs:135-147`.

The published [x402 v1 specification, section 5.3](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v1.md#53-settlementresponse-schema)
marks `payer` as required in `SettlementResponse`, and section 7.2 includes it
in the failure example. The generic `/settle` error response never includes
`payer`, even when a valid signed payer is available and settlement fails only
because its nonce is already used.

**Independent reproduction:** submit a valid v1 signed payment to `/settle`
with mocked on-chain `authorizationState = true`. The response is HTTP 400:

```json
{
  "success": false,
  "errorReason": "replayed_nonce",
  "errorMessage": "The USDC contract reports that this authorization nonce was used.",
  "transaction": "",
  "network": "base-sepolia"
}
```

The required payer is absent; the strict schema assertion fails. The checked-in
test titled “returns the v1 settlement error fields” also omits a payer assertion
and therefore passes despite the incomplete response.

There are additional undeclared failure conventions within this same protocol
surface: `settlement_pending` uses `success:false` with a nonempty transaction,
and the resource server returns 502 without `X-PAYMENT-RESPONSE` for structured
HTTP-200 failed/pending settlement. The [v1 HTTP transport](https://github.com/x402-foundation/x402/blob/main/specs/transports-v1/http.md)
shows payment-failure 402 responses with the settlement header. A conservative
pending extension is reasonable, but it must be described as such rather than
covered by an unqualified strict v1 claim.

**Required:** include the payer in failures where it has been established,
define schema-consistent behavior when malformed input prevents identifying a
payer, and test complete success/failure response shapes. Align the failure
transport with v1 or explicitly document the retained extensions, custom error
codes, and status/header differences.

## Independent live settlement verification

Read-only calls to Base's documented public RPC, `https://sepolia.base.org`,
retrieved the actual transaction, receipt, block, token metadata, domain
separator, and authorization state. The token address also matches
[Circle's Base Sepolia USDC listing](https://developers.circle.com/stablecoins/usdc-contract-addresses).

| Field | Independently verified value |
| --- | --- |
| Transaction | `0x560b87210518f6e5dd1f1c74677e9955a068336fe7131bb98d685b8b4dd76a57` |
| RPC and signed transaction chain ID | `84532` |
| Block / receipt status | `70175732` / `0x1` |
| Block hash | `0x238c0f8fe5c0daac5f91fe6c10a3a96d0e875e82ab4cf817e1bba0555c0d9bae` |
| Facilitator sender | `0xb460DeE479B785a081921F9A892883dB6FdE3d20` |
| Target token | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| Decoded method | `transferWithAuthorization` |
| Payer | `0xDFbdEAB67E4adAeadb8C362570740ab7060C99b0` |
| Recipient | `0x6576513A5B66E4Bce39856BCc80a3Bc51F48930B` |
| Amount | `1000` atomic USDC, or `0.001 USDC` |
| Authorization nonce | `0x9030c3dbcb1b61ff2741c5e19db6142940dd73dc039a8abbd91314b1a01d83f6` |
| Authorization window / inclusion timestamp | `1796957002 < 1796957015 < 1796957067` |
| Token domain name / version | `USDC` / `2` |
| `DOMAIN_SEPARATOR()` | `0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818` |

The payer, recipient, amount, nonce, transaction, and network match
`demo_transcript.txt:2-8` and the demo entry in `runs.json`. The receipt contains
matching token-emitted `AuthorizationUsed(authorizer, nonce)` and
`Transfer(from, to, value)` events. The nonce currently reports used.

I recomputed the EIP-712 domain separator and recovered the recorded payer from
the `v/r/s` signature words in the transaction calldata using the six-field
`TransferWithAuthorization` type. Both checks passed. The authorization was
valid at the block timestamp.

These checks establish the real successful payment. The transcript's historical
HTTP lines remain recorded evidence; independently, the supplemental signed
local HTTP flow passed through the actual resource server and facilitator with
mocked settlement, including rejection of a subsequent replay.

## Credential and publication hygiene

`git ls-files` contained 14 reviewed files and no `.env`, key store, or demo-key
file. `.demo-keys.json` is ignored by `.gitignore:3`, mode **0600**, and has never
been tracked. Its two private-key values were compared in memory against the
tracked files and all 40 reachable historical Git blobs without printing the
keys; there were no matches. Additional credential-pattern checks and manual
inspection found no other credential literals. Public addresses, transaction
hashes, domain hashes, and authorization nonces in the evidence are not private
keys.

The application, tests, dependency manifests, transcript, and existing documents
remain unchanged. The pre-existing untracked briefs and execution logs were left
untouched and are excluded from this commit.
