# Reliability and performance test ledger

Commands run from the repository root unless prefixed with `Web:`. Local tooling:
Node 26.8.1, pnpm 10.0.0, Rust 1.98.1; locked dependencies. Cargo cache:
`CARGO_HOME=$TMPDIR/canvas-task3-cargo`. Browser/socket tests required permission to
run outside the execution sandbox and used their own temporary fixture state.

## Passed

| Check | Command | Result |
|---|---|---|
| Rust | `cargo test --locked --manifest-path LocalConnector/cli/Cargo.toml` | 191 passed after review fix (168 library + 23 integration) |
| Rust formatting | `cargo fmt --manifest-path LocalConnector/cli/Cargo.toml -- --check` | Passed |
| Web renderer setup | `Web: pnpm prepare:renderer && pnpm prepare:preview` | Passed |
| Available Web suites | `Web: pnpm exec vitest run --exclude tests/control.test.ts` | 187 passed, 1 optional evaluation skipped |
| Web types/build | `Web: pnpm typecheck && pnpm build` | Passed |
| Relay/stream/feed regressions | `node --test DisplayRelay/test/*.test.mjs LocalConnector/host/tests/capture.test.mjs LocalConnector/host/tests/stream-profile.test.mjs LocalConnector/feeds/*.test.mjs` | 38 passed (14 relay, 8 capture/profile, 16 feeds) |
| Native recovery | `node LocalConnector/host/tests/recovery-e2e.mjs` with isolated `NOVA_HOST_CHROME` | Passed: immediate SIGKILL after durable ack, exact state, clean restart, lost-ack reload, corrupt checkpoint and health redaction |
| Native viewport/media | `node LocalConnector/host/tests/viewport-e2e.mjs` with isolated `NOVA_HOST_CHROME` | Passed four CSS-size/DPR cases, profile selection, actual VP8/Opus, screenshots and reconnects |
| Java helpers | `org.junit.runner.JUnitCore local.skylight.novakiosk.DisplayDimensionsTest local.skylight.novakiosk.ReceiverHealthTest` with temporary compiled classes/JUnit/JSON jars | 6 passed; excludes Android Activity integration |
| Encoder benchmark | `node LocalConnector/host/tests/stream-benchmark.mjs --seconds 5` | Four bounded cases passed |
| Encode/decode matrix | `node LocalConnector/host/tests/performance-matrix.mjs --seconds 5 --baseline 7bbeec509aa96e8551a912b73add76c35af240ab` and `--reverse` | All 12 cases passed; actual software VP8/Opus decode; contention outlier retained |
| Active relay comparison | `node DisplayRelay/bench/forwarding.mjs --out /tmp/relay.json` and baseline `--relay-module` | 12 baseline/changed cases passed, including 64 active pairs and a paused receiver |
| Patch whitespace | `git diff --check` | Passed |

Native browser checks used
`NOVA_HOST_CHROME=$HOME/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome`.
The performance matrix defaults to upstream `ae2657d`; its explicit local
snapshot override above is necessary only for this source-only checkout.
The relay baseline module was exported with
`git show 7bbeec509aa96e8551a912b73add76c35af240ab:DisplayRelay/server.mjs > $TMPDIR/canvas-relay-baseline.mjs`.
Run its benchmark with `--relay-module $TMPDIR/canvas-relay-baseline.mjs`.

Java helpers compiled using temporary Temurin 17.0.21+9, JUnit 4.13.2,
Hamcrest and JSON 20240303; class/jar outputs are in `$TMPDIR/canvas-task3-java`.
Final logs are `$TMPDIR/canvas-task3-{rust,web,node,java}-final.log`, with Web build
in `$TMPDIR/canvas-task3-web-build-final.log`, native recovery in
`$TMPDIR/canvas-task3-recovery-e2e.log`, and viewport in `$TMPDIR/canvas-task3-viewport.log`.
Raw performance evidence is committed in this directory and linked from the
[verification overview](reliability-2026-10-26.md).

## Failed earlier, corrected and rerun

- Sandboxed browser/socket tests failed with process/socket `EPERM`; the same
  isolated checks passed with escalation.
- Contract-count and fixture failures were corrected. Real crash tests exposed
  CDP disconnect cleanup and asynchronous localStorage durability; both were fixed
  and the final native checkpoint integration passes.
- Formatting checks found newly added unformatted tests; rustfmt was applied and
  the final check passes.

## Still blocked or not run

- Full `Web: pnpm test` could not start `tests/control.test.ts`: Elixir is absent
  and Docker socket access is denied by the operating system. Those 22 tests
  remain unrun locally; they are not counted among passing suites.
- Android Gradle compile/unit tasks remain blocked at explicit SDK license
  approval. Automatic approval review denied recording license acceptance, and
  the denied command did not execute. Six Java helper tests do not prove the
  modified Activity compiles. No license has been accepted.
- The optional component evaluation was skipped.
- Physical device/Media3 decode, WAN/TLS/proxy production load, glass-to-glass
  latency, long-duration saturation/thermal tests and hosted CI were not run.
  See the [physical/staging runbook](../physical-performance-runbook.md).

No production load, live renderer restart, dashboard replacement, physical-frame
installation, push, PR, merge or deployment was performed.

## Independent final review follow-up

See [exact test names, license scope, provenance and review findings](final-review-2026-10-26.md). Four pure cases from the blocked 22-test control suite passed in a temporary isolated extraction; 18 service-dependent cases remain unrun. The original suite itself remains blocked.

Update: all 22 original control tests subsequently passed with isolated Erlang/Elixir tooling. Total Web coverage is 209 passed across separate available-suite and control-suite runs, plus one optional skip. See the final-review follow-up for runtime reproduction and unchanged-baseline dependency audit findings.

Longer verification: matched baseline/changed relay `--soak` runs each passed two 120-second cases, with heartbeat, slow-client isolation and a midpoint reconnect. No resource guard fired. See the relay performance report for actual received throughput, timing exclusions and raw samples.

After soak review, added explicit slow-closure/30-second fixture deadline and reconnect-presence assertions. The six-case five-second smoke matrix passed with the new closure timestamp/guard. Both recorded soak reports also passed non-null reconnect and observed-closure checks. Socket/process cleanup was verified; no benchmark or Erlang fixture processes remain. Interrupted attempts are excluded from successful evidence.

## Final authorized follow-up

SDK acceptance was explicitly approved and completed through Google's SDK manager. Full Android source/unsigned-debug APK build and all six Gradle unit tests pass with AGP9.2.1/Gradle9.4.1. See [Android verification](android-build-2026-10-26.md), including the retained targetSdk32 release-lint failure. [Dependency remediation](dependency-remediation-2026-10-26.md) updates only Bandit1.14.0, plug_crypto2.2.1 and required Thousand Island1.6.0; audit is clear, native service tests34/34 and control tests22/22 pass. Earlier pending-license/uncompiled/audit-vulnerable notes are historical.

A read-only check of the original private repository failed because Git authentication was unavailable. No normal upstream checkout became available, credentials/trust were not changed, and no reconstructed history was published. The checked patch remains the transfer artifact for an authenticated normal upstream checkout. Physical/WAN/staging and release-policy limitations remain explicit.
