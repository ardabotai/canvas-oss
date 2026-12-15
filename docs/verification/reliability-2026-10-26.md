# Canvas reliability implementation — isolated local verification

The reviewed upstream main was verified through the connected GitHub API as
`ae2657dca8664a6cb9e64cec4e7082fdf30aa48c`. No editable Git checkout was found on
render-host. The task reconstructed an isolated source checkout from local archives
and authenticated GitHub reads, checking every included baseline file against
its upstream Git blob hash. Local HTTPS Git authentication was unavailable and
SSH had no trusted GitHub host key; credentials/trust settings were not changed.

The local branch is `canvas-reliability-local`. Its initial commit is a verified
source snapshot, **not upstream Git history**. Three large binary assets could
not be read through the connector and were omitted from that snapshot:
`Design/canvas/exploration/analog-direction.png`,
`Design/canvas/exploration/selected-direction.png`, and
`Web/public/downloads/canvas-android.apk`. They are not part of the implementation
patch. Apply the exported patch to a normal checkout at the upstream commit;
do not publish this source snapshot as replacement history or release content.

## Implementation

- [Recovery](../recovery.md): session/origin-scoped durable appliance profile,
  approved workspace/component state, stale restored status, generation fencing,
  owned-worker recovery and prompt CDP disconnect cleanup.
- [Doctor](../canvas-doctor.md): read-only combined local/relay/page/receiver/feed
  report, version/protocol/viewport checks, timestamp aging and truthful unknowns.
- [Streaming](../streaming-profiles.md): explicit static/animation profiles,
  local-pressure feedback, encoder and consumer-byte metrics and a reproducible
  real-WebCodecs synthetic benchmark.
- [Managed feeds](../../LocalConnector/feeds/README.md): optional host process for
  existing HTTPS JSON → component-data delivery; private caching, backoff,
  freshness, cancellation, crash-safe locking and uncertain-delivery reconciliation.
- [Relay performance](../relay-performance.md): bounded direct Buffer forwarding,
  per-consumer backpressure, generation-safe teardown, active-media admission,
  baseline/changed active HTTP media load tests and Node/Go/Rust assessment.

The complete [test ledger](reliability-checks-2026-10-26.md) separates passed,
failed, blocked and not-run checks with reproduction commands.

## Evidence boundaries

All tests use temporary state and synthetic content. The existing dashboard, live
renderer service and physical frame were not changed. No deployment, restart of
a live service, device installation, push, PR, merge or release was performed.

The benchmark's four five-second cases use Chromium 153.0.8010.12 and the actual
WebCodecs encoder/muxer. Static scene traffic falls from 314.1 to 195.6 Kbps
(37.7%); frames fall from 147 to 25. Animated scene traffic falls from 681.6 to
264.5 Kbps (61.2%) with reduced motion cadence. Queue drops were zero. These are
short synthetic browser-to-host measurements, not physical device results or
end-to-end network adaptation. Raw samples are in
[stream-benchmark-2026-10-26.json](stream-benchmark-2026-10-26.json).

The native immediate-crash sample measured 1,103 ms to a new capturing generation
and 1,758 ms to verified restored approved state. This is one synthetic sample,
not a percentile or a physical-device result. The expanded
[performance matrix](../performance-matrix.md) contains source-to-software-decode
p50/p95 and reconnection timings, with explicit transport exclusions. The relay
comparison delivered all healthy data at 64 pairs / at most 16 Mbps aggregate:
1.37% of one core, 85.45 MiB sampled peak RSS and 2 ms worst-peer p95 payload age.
No throughput speedup or maximum connection count is claimed.

[Bandwidth/cost projections](../bandwidth-cost.md) use measured averages and
hypothetical 720-hour usage before allowance. [Cloudflare and WebRTC feasibility](../cloudflare-feasibility.md)
is sourced evaluation only; no migration or infrastructure change was performed.

## Dependency and approval limits

The full Web command reaches the control suite but cannot start its Elixir
connection service: Elixir is absent and Docker socket access is denied by the
operating system. The remaining Web suites run separately; the optional component
evaluation remains skipped. No daemon permissions or system settings were changed.

Android's pure Java dimensions/telemetry tests pass with temporary Temurin
17.0.21+9, JUnit 4.13.2 and JSON 20240303. Full Gradle compilation reaches the
missing Android SDK license dependency. Automatic approval review denied recording
SDK license acceptance because explicit human authorization is required for legal
terms. That command did not execute and the license remains unaccepted. The
full modified APK compile/unit-test task remains blocked pending that approval.
Gradle 9.3.1 and the temporary SDK are under `/tmp`; no signing credentials were
created. An SDK tools listing created a CLI cache under `~/.android/cli`.

## Rollout requirements

Build/test the APK after license authorization and run the missing Elixir suite
in a supported environment. Apply the patch to the verified upstream checkout,
review it, then seek separate rollout authorization. Upgraded renderer/Web/relay
and APK must be rolled out deliberately; old receiver telemetry stays unknown.
An existing ephemeral renderer profile is not migrated automatically: preserve
or explicitly export the approved board before replacing that renderer during
rollout. Configure/start any managed feeds explicitly with existing provider
credentials outside authored content. Physical panel rendering, network behavior,
device reconnection and dashboard recovery require a later approved device test.

Follow-up: all 22 original control tests passed with a temporary isolated Erlang/Elixir runtime, removing that dependency blocker. Matched relay soaks added two 120-second cases per version; see the updated relay report. Android license/compile and physical/staging limitations remain. Existing baseline dependency advisories are enumerated in the final-review report.

## Final authorized follow-up

SDK acceptance was explicitly approved and completed through Google's SDK manager. Full Android source/unsigned-debug APK build and all six Gradle unit tests pass with AGP9.2.1/Gradle9.4.1. See [Android verification](android-build-2026-10-26.md), including the retained targetSdk32 release-lint failure. [Dependency remediation](dependency-remediation-2026-10-26.md) updates only Bandit1.14.0, plug_crypto2.2.1 and required Thousand Island1.6.0; audit is clear, native service tests34/34 and control tests22/22 pass. Earlier pending-license/uncompiled/audit-vulnerable notes are historical.

A read-only check of the original private repository failed because Git authentication was unavailable. No normal upstream checkout became available, credentials/trust were not changed, and no reconstructed history was published. The checked patch remains the transfer artifact for an authenticated normal upstream checkout. Physical/WAN/staging and release-policy limitations remain explicit.
