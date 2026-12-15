# Canvas doctor

Run `canvas display-doctor --screen NAME` on the selected renderer computer (or
`display_doctor` with JSON stdin). It is read-only: no navigation, pairing,
publication, restart, test page or media connection is started. The output is a
single JSON report with `health`, `sampledAtUnixMs` and actionable `checks`.
`ok:true` means the report completed, not that the display is healthy.

- `pass`: affirmative evidence for that specific check.
- `warn`: stale/recovered information or a condition requiring investigation.
- `fail`: observed failure or disagreement.
- `unknown`: the necessary evidence is unavailable, too old, or unsupported.

The report joins a live private worker probe, existing safe startup diagnosis,
a bounded relay status request, an allowlisted read of the owned appliance page,
and the managed feed runner's sanitized `feeds/status.json`. It deliberately
omits credentials, pairing links, authored source/data, URLs and console messages.
An unreachable worker's saved status is historical diagnosis only. An unreachable
relay does not prevent local checks. Each request is bounded; the normal worst
case is approximately 11 seconds plus connection setup.

## What the checks prove

Renderer/relay connectivity is separate from page paint, capture freshness and
receiver rendering. The page's approved component paint receipt is a completed
render, not proof of continuing frames. Capture age is measured at the encoder,
including elapsed time since the sample. A static workload may legitimately hold
a frame. Receiver progress comes from Media3 decoder output counters, sampled on
the player thread each second and carried on the existing heartbeat. It is not
physical panel verification or end-to-end latency. The receiver report includes
sample age, and the relay adds elapsed time since receipt; reports older than
15 seconds cannot establish current receiver health or compatibility.

Protocol compatibility compares reported renderer, relay and APK protocol values
with protocol 1. Product versions are informational, since their version formats
are different. Legacy clients without telemetry remain unknown. Viewport checks
compare receiver target, relay acknowledgement, worker configuration and actual
owned-page CSS size/DPR, never encoded video pixels.

Managed-data status covers configured feeds only. It requires a live runner
heartbeat, a non-expired fetch, successful delivery and known fresh upstream
observation time to claim fresh. Missing upstream timestamps stay unknown. A
recovered approved board is explicitly warned as potentially stale regardless of
connection or successful rendering. Arbitrary authored fetches are unobservable.

## Rollout and validation

New receiver telemetry is optional and backward compatible. The APK reports its
installed package version; no version is inferred from a downloadable APK. New
relay fields are authenticated to the agent role, bounded, allowlisted, isolated
per device and cleared on host-session revocation. Wrong session generations
cannot overwrite current measurements. No deployment or physical-frame install
is performed by doctor or its tests.

Tests: `cargo test --manifest-path LocalConnector/cli/Cargo.toml doctor::tests`,
`node --test DisplayRelay/test/*.test.mjs`, and receiver JUnit
`ReceiverHealthTest` (no-frame unknown, held-frame age, reconnect/generation reset).
The existing Android Gradle unit test task includes these tests. Real panel,
network and rollout validation still require explicit approval.

## Verification on render-host, 2026-10-26

- Rust doctor regression suite: 12 passed. Includes missing/stale evidence,
  protocol mismatch, actual viewport disagreement, historical worker diagnosis,
  private preview paint exclusion, feed observation aging and delivery failures.
- Relay suite: 10 passed, using temporary directories, synthetic identities and
  ephemeral loopback sockets. No production relay was contacted.
- JUnit: 6 passed with temporary Temurin 17.0.21+9, JUnit 4.13.2 and JSON 20240303
  (3 receiver-health tests plus 3 existing display-dimension tests).
- An empty isolated profile CLI smoke test returned a complete actionable report
  with missing configuration and unknown observations, without network access.
- `git diff --check`: passed.
- Full Android Java compile/unit-test task: **blocked**, not passed. Gradle 9.3.1
  and AGP 9.1.0 reached the SDK dependency check; platform 37.0 and build-tools
  36.0.0 require SDK license acceptance. Automatic approval review denied recording
  that acceptance because explicit human authorization was missing. No license
  was accepted and no Android app was built or installed by these checks.

Temporary build dependencies are under `/tmp/canvas-task3-java` and
`/tmp/canvas-task3-android`. The latest SDK-manager wrapper unexpectedly unpacked
its CLI cache under the user's `.android/cli` while listing installed packages;
subsequent build dependencies and Gradle caches were directed to `/tmp`. No
security settings, credentials, live renderer or device state were changed.
