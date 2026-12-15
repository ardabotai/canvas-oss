# Final independent review follow-up

## Benchmark scope

16 Mbps is **aggregate**, not per pair. Each case offered traffic for five seconds plus a short drain. The 64-pair case offered 250 Kbps per pair (128 HTTP media connections); the 16-pair case offered 1 Mbps per pair. Both baseline and changed relay ran the same six cases, in separate processes. At 64 pairs baseline/changed CPU was 1.30%/1.37% of one core and sampled peak RSS 85.34/85.45 MiB. This does not demonstrate a speedup or production capacity.

The slow-client case offers 13 Mbps to one paused receiver and 1 Mbps each to three healthy receivers, still 16 Mbps aggregate. Changed relay observed 42 backpressure pauses and one deadline disconnect; healthy peers had zero missing records/errors. Regression tests additionally exercise drain/reconnect, old-deadline cleanup, buffer limits and admission cleanup. Synthetic timestamped records are not decodable WebM. See [full report](../relay-performance.md).

## Exact control-suite coverage

All 22 test bodies below were originally blocked by the file-wide Elixir `beforeAll` setup. `erl`, `elixir` and `mix` are absent; Docker exists but daemon access was denied by the OS. Running the suite unchanged still requires an available compatible runtime. No daemon permission/system changes were attempted. An isolated user-local Erlang/Elixir installation could be considered without changing live services, but it is not installed/validated here; the current environment cannot run the 18 service-dependent tests.

Four pure schema/documentation cases were safely extracted verbatim into a temporary Vitest file with their original imports/constants, without the service lifecycle hooks. All four passed, then the temporary file was removed. This is supplemental coverage, not a successful full-suite run. Log: `$TMPDIR/canvas-task3-control-pure-review.log`.

1. **Unrun: service dependency** — real Elixir grants are single use and separate owner and agent authority
2. **Unrun: service dependency** — pairing_status verifies a code without consuming it
3. **Unrun: service dependency** — rejects malformed pairing codes before lookup
4. **Unrun: service dependency** — HTTP distinguishes a mistyped code, malformed input, and an existing claim
5. **Unrun: service dependency** — serves a machine-readable pairing spec
6. **Unrun: service dependency** — waits for real WebSocket ack and deduplicates concurrent and completed mutations
7. **Unrun: service dependency** — explicit owner replacement revokes old access while a separate tab remains usable
8. **Unrun: service dependency** — transport loss before ack reports unknown while keeping durable authority
9. **Unrun: service dependency** — adapter timeout is unknown, never automatically retries, and retains the actual single result
10. **Unrun: service dependency** — bounds receipt history without eviction and frees budgets on revoke
11. **Unrun: service dependency** — invalid receipts block subsequent effects after an uncertain commit
12. **Unrun: service dependency** — protects internal RPC, WebSocket origin and public owner creation
13. **Supplemental pass** — generates instructions and schemas from every tool definition
14. **Supplemental pass** — rejects data outside browser persistence limits
15. **Supplemental pass** — accepts set_component_data merge without extra keys
16. **Unrun: service dependency** — bounds room admission and cannot use agent credentials to attach an owner socket
17. **Unrun: service dependency** — replaces a stale socket with the same owner credential
18. **Unrun: service dependency** — recovers lost claims and durable receipts after service restart, then persists explicit revocation
19. **Unrun: service dependency** — persists queued source across a complete service restart, scopes status, and cancels without a browser
20. **Supplemental pass** — queue schema limits expiry and admits only source creates and updates
21. **Unrun: service dependency** — publishes matching HTTP, MCP, machine-readable and installable agent contracts
22. **Unrun: service dependency** — rejects fake and cross-canvas pairing_status tokens

## Android approval scope — no acceptance retried

The exact required license is **Android Software Development Kit License Agreement**, repository identifier `android-sdk-license`, dated January 16, 2019 in the downloaded Google repository metadata. The failed Gradle build requested stable packages `platforms;android-37.0` and `build-tools;36.0.0`; both reference it. The temporary SDK also contains prepared build-tools 37.0.0, which references the same license but does not satisfy Gradle's requested 36.0.0 version. No Android preview license is requested.

Official [full SDK agreement](https://developer.android.com/studio/terms) and [SDK manager license instructions](https://developer.android.com/tools/sdkmanager#accept-licenses). Read the complete terms before authorizing. They form a legal agreement with Google; an individual acting for an organization needs authority to bind it. They cover permitted SDK use, restrictions, privacy, warranties/liability, termination and governing law. This summary is not a substitute for the terms.

The previously denied action would create only `$TMPDIR/canvas-task3-android/sdk/licenses/android-sdk-license`, containing the SHA-1 acceptance token `9002c006f4b8d9a16e715a9fa4df30ddb8abf9d9` derived from that metadata's stripped license text, and save a local copy of the text under the same temporary task tooling directory. The file is currently absent. This would record acceptance; no command has retried it. Explicit authorization must cover accepting that agreement on the user's/entity's behalf for the temporary SDK, then completing isolated Gradle compilation/unit tests. It would not authorize installation on a frame, signing/release, deployment or any unrelated license. If another license is requested, stop and identify it separately.

## Reconstruction and safe upstream application

Authenticated GitHub main resolved to `ae2657dca8664a6cb9e64cec4e7082fdf30aa48c`. A fresh final check compared all Git blob IDs in local baseline `7bbeec509aa96e8551a912b73add76c35af240ab` with the untruncated authenticated remote tree: **540 included blobs, zero mismatches**. The remote tree has 543 blobs. The three omitted binaries are the two design PNGs and prebuilt APK listed in the [provenance report](reliability-2026-10-26.md). They are untouched by the patch. Git blob verification covers the exact bytes; it does not reconstruct upstream commit ancestry or verify a signed commit.

Safest transfer: use an existing authenticated normal upstream clone, preserve its unrelated work, create a new isolated worktree/branch at the full upstream commit above, run `git apply --check /absolute/path/canvas-reliability.patch`, then `git apply /absolute/path/canvas-reliability.patch`. Review the diff and run relevant tests there. If main advanced, apply first at the verified base and explicitly review subsequent integration conflicts. Do not force application or publish the reconstructed local history. No fetch, upstream mutation, push or deployment is performed by these instructions.

## Independent code review and residual risks

An independent reviewer covered native recovery/acknowledgment and Web startup, doctor/receiver telemetry, capture profiles and cleanup, relay bounds/admission, and feed refresh/reconciliation/cancellation. One substantive P2 compatibility regression was found and fixed: native recovery had bounded field lengths in UTF-8 bytes while Web validates JavaScript UTF-16 units. Legitimate non-ASCII content could fail native saves. Field bounds now match Web; the independent 10 MiB checkpoint byte cap remains. Regression tests cover Unicode title, source, nested slots, data/state, durable round-trip and over-limit rejection.

Focused native recovery tests: six passed. Independent relay forwarding/profile checks and all 16 feed tests passed; the feed suite needed isolated socket access after a sandboxed attempt stalled. Supplemental pure control checks: four passed. Post-fix full Rust suite: **191 passed** (168 library + 23 integration), log `$TMPDIR/canvas-task3-rust-review-escalated.log`. The first sandboxed rerun failed 10 socket-dependent cases with permission errors; the isolated escalated rerun passed all cases. Native crash recovery rerun passed immediate SIGKILL, exact approved state, clean restart, lost-ack reload and corrupt-checkpoint rejection; log `$TMPDIR/canvas-task3-recovery-review-final.log`. Its single sample was 1,103 ms to capture and 1,767 ms to approved-state verification. Formatting and whitespace checks passed.

Concrete residual risks remain:

- Android Activity/Media3 integration is not compiled. The failed Gradle log also warns that AGP 9.1.0 was tested only through compile SDK 36.1, whereas this existing project uses 37.0; resolving licenses does not itself resolve or validate that compatibility.
- Eighteen service-dependent control test bodies remain unrun; four additional pure cases passed separately, not through the original suite lifecycle.
- Web/native checkpoint schemas are maintained separately. Future changes need parity tests. The total byte cap intentionally rejects theoretically maximal combined content even when individual fields fit.
- Crash tests cover process death, not physical power loss or all failing-filesystem modes. Atomic-write failure coverage is bounded.
- Short loopback relay tests do not prove hosted TLS/proxy behavior, sustained memory stability, peak-bitrate capacity or device decoding. No capacity maximum is promised.
- Static profiles sacrifice motion cadence. Local pressure feedback is not receiver-aware network adaptation.
- Provider freshness remains unknown without reliable observation timestamps. Arbitrary authored data-fetch code is outside managed-feed observability.


## Control dependency blocker resolved

All **22 original control tests passed** against a real isolated ConnectionService in 9.57 seconds. The preceding blocked/supplemental notes are historical: none of these 22 remains unrun. Combined with the prior separate suites, Web coverage is 209 passed and one optional skip. Log: `$TMPDIR/canvas-task3-control-with-elixir.log`.

Elixir 1.20.4-1 and Erlang 29.1.1-1 / OTP29 came from 13 configured distro packages extracted under `$TMPDIR/canvas-task3-elixir/root`; archive SHA-256 values matched existing `/var/lib/pacman/sync/extra.db` metadata. No system package installation, Docker permission changes, credentials or SDK license acceptance were needed. URL/hash inventories are `$TMPDIR/canvas-task3-elixir/urls.txt` and `verified-package-sha256.txt`. Cleanup confirmed no remaining Erlang process or fixture state directory.

Reproduce from `Web` (temporary tooling must still exist):

```sh
PATH=$TMPDIR/canvas-task3-elixir/root/usr/bin:$TMPDIR/canvas-task3-tools/node_modules/.bin:$PATH \
ERL_ROOTDIR=$TMPDIR/canvas-task3-elixir/root/usr/lib/erlang ERL_FLAGS='+S 2:2 +A 2' \
LD_LIBRARY_PATH=$TMPDIR/canvas-task3-elixir/root/usr/lib \
MIX_HOME=$TMPDIR/canvas-task3-elixir/mix HEX_HOME=$TMPDIR/canvas-task3-elixir/hex \
MIX_DEPS_PATH=$TMPDIR/canvas-task3-elixir/deps MIX_BUILD_PATH=$TMPDIR/canvas-task3-elixir/build \
pnpm exec vitest run tests/control.test.ts
```

### Existing dependency audit findings

`mix hex.audit` exited 1; `$TMPDIR/canvas-task3-elixir-audit.log` reported the following. `Web/ConnectionService/mix.lock` is byte-for-byte unchanged from verified baseline `ae2657d` (local snapshot `7bbeec`). Bandit serves the Elixir ConnectionService, not the Node DisplayRelay media forwarding path. Application configuration enables Bandit with `log_protocol_errors: false`; this is not evidence that the affected parsing/HTTP2/WebSocket paths are unreachable. No exploit or production reachability assessment was performed. Package versions remain unchanged pending separately validated dependency remediation.

| Locked package | Advisory IDs | Reported affected functionality |
|---|---|---|
| bandit 1.12.5 | [CVE-2026-109584, GHSA-7gfj-7gvq-3xqj](https://osv.dev/vulnerability/EEF-CVE-2026-109584) (HIGH) | HTTP/2 cookie crumb join expands a small HPACK header block into an unbounded allocation in Bandit |
| bandit 1.12.5 | [CVE-2026-108529, GHSA-j363-h72p-296m](https://osv.dev/vulnerability/EEF-CVE-2026-108529) (HIGH) | SETTINGS and stream-0 WINDOW_UPDATE frames trigger quadratic work over blocked streams in Bandit |
| bandit 1.12.5 | [CVE-2026-110314, GHSA-2v5v-8f9v-xh85](https://osv.dev/vulnerability/EEF-CVE-2026-110314) (MEDIUM) | WebSocket frames keep reaching the WebSock after a server-initiated close in Bandit |
| bandit 1.12.5 | [CVE-2026-115269, GHSA-p2qv-vx88-385x](https://osv.dev/vulnerability/EEF-CVE-2026-115269) (HIGH) | HTTP/2 WINDOW_UPDATE and SETTINGS frames reset the request body read timeout in Bandit |
| bandit 1.12.5 | [CVE-2026-114216, GHSA-w5wc-g2hc-g7m2](https://osv.dev/vulnerability/EEF-CVE-2026-114216) (MEDIUM) | Chunk extensions accept bare LF and CR, enabling request smuggling in Bandit |
| bandit 1.12.5 | [CVE-2026-108525, GHSA-c3g7-2pg5-qvwh](https://osv.dev/vulnerability/EEF-CVE-2026-108525) (HIGH) | HTTP/2 inbound flow control is not enforced, letting a client queue unbounded DATA in stream processes in Bandit |
| bandit 1.12.5 | [CVE-2026-110499, GHSA-47x4-3fxf-82fr](https://osv.dev/vulnerability/EEF-CVE-2026-110499) (HIGH) | Client-chosen HPACK encoder table size is applied uncapped, growing per-connection state with every response in Bandit |
| bandit 1.12.5 | [CVE-2026-111101, GHSA-jwh3-j29h-qfmw](https://osv.dev/vulnerability/EEF-CVE-2026-111101) (HIGH) | HTTP/1.1 chunked request bodies made of 1-byte chunks amplify memory use in Bandit |
| bandit 1.12.5 | [CVE-2026-111103, GHSA-2238-pgfc-w82m](https://osv.dev/vulnerability/EEF-CVE-2026-111103) (HIGH) | HTTP/2 StreamError recovery rolls back connection state and bypasses per-connection limits in Bandit |
| bandit 1.12.5 | [CVE-2026-113436, GHSA-29cr-8477-rg6r](https://osv.dev/vulnerability/EEF-CVE-2026-113436) (HIGH) | Quadratic bignum parsing of Content-Length and Host port values in Bandit |
| bandit 1.12.5 | [CVE-2026-114213, GHSA-cpx7-qf6w-jc63](https://osv.dev/vulnerability/EEF-CVE-2026-114213) (HIGH) | WebSocket 1-byte continuation frames bypass `max_fragmented_message_size` in Bandit |
| bandit 1.12.5 | [CVE-2026-105659, GHSA-69m6-wcv4-rwcf](https://osv.dev/vulnerability/EEF-CVE-2026-105659) (HIGH) | HTTP/2 blocked-send deadlines reset on every WINDOW_UPDATE, letting a trickle pin stream processes indefinitely in Bandit |
| bandit 1.12.5 | [CVE-2026-105660, GHSA-v53v-9hvg-37jf](https://osv.dev/vulnerability/EEF-CVE-2026-105660) (MEDIUM) | Unvalidated HTTP/1 request-target authority lets a client choose conn.host and conn.port in Bandit |
| plug_crypto 2.2.0 | [CVE-2026-105963, GHSA-ffw9-w85g-f2vh](https://osv.dev/vulnerability/EEF-CVE-2026-105963) (MEDIUM) | Secret key base exposed in stack trace arguments on wrong-typed Plug.Crypto arguments |

## Final authorized follow-up

SDK acceptance was explicitly approved and completed through Google's SDK manager. Full Android source/unsigned-debug APK build and all six Gradle unit tests pass with AGP9.2.1/Gradle9.4.1. See [Android verification](android-build-2026-10-26.md), including the retained targetSdk32 release-lint failure. [Dependency remediation](dependency-remediation-2026-10-26.md) updates only Bandit1.14.0, plug_crypto2.2.1 and required Thousand Island1.6.0; audit is clear, native service tests34/34 and control tests22/22 pass. Earlier pending-license/uncompiled/audit-vulnerable notes are historical.

A read-only check of the original private repository failed because Git authentication was unavailable. No normal upstream checkout became available, credentials/trust were not changed, and no reconstructed history was published. The checked patch remains the transfer artifact for an authenticated normal upstream checkout. Physical/WAN/staging and release-policy limitations remain explicit.
