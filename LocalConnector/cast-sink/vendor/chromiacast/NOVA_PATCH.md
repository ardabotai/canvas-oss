# Nova owned-session teardown patch

Base: crates.io `chromiacast =0.3.1`, VCS SHA
`65a398c7fe1b0b65c5fe9e3455f047eae5b50631` (preserved in
`.cargo_vcs_info.json`). Source, original manifests/lockfile, MIT LICENSE and
THIRD_PARTY_NOTICES are preserved. Nova uses a direct, exact-version path dependency;
there is no registry fallback. No RTP, discovery or authentication changes.

Modified upstream file: `src/control/mod.rs`. Added regression module:
`src/control/ownership_tests.rs`. Other upstream source files are unchanged.

- Separate observed applications (events) from sender-owned applications (teardown).
- Only a RECEIVER_STATUS correlated to this connection's pending LAUNCH, with a
  matching app ID and nonempty session/transport IDs, can confer ownership. Returning
  an already observed foreign session fails. Request-ID-free or mismatched status
  does not complete a launch or confer ownership. This intentionally removes the
  upstream no-request-ID fallback: ambiguous launch evidence fails closed. A receiver
  using that fallback can time out and requires separate compatibility qualification.
- Reconcile ownership on every status by app, transport AND session ID; disappearance,
  replacement (including transport reuse) and application transport CLOSE revoke it.
- Close and command-channel EOF (including public CastConnection Drop) only tear down
  owned sessions. Dropping a JoinHandle leaves the task running to perform EOF cleanup.
- Explicit stop is checked inside the control loop before writing either CLOSE or
  STOP. Foreign/stale apps are no-ops; owned apps are removed before sending, preventing
  duplicate STOP or reacquisition from a delayed status. A failed write is reported;
  it does not authorize stopping a replacement.
- ReceiverStatus/ApplicationStopped events continue to include observed foreign apps.
  Session replacement now emits ApplicationStopped even when the transport is reused.

Tests use Tokio duplex streams and the real Cast framing/control loop plus public
status/launch/stop/close/Drop paths. They assert actual STOP session IDs for busy,
failed-launch, owned launch, replacement/disappearance, explicit-stop, transport-close,
uncorrelated/sessionless launch and foreign explicit-stop cases; no receiver is needed.

```sh
cargo test --locked --manifest-path LocalConnector/cast-sink/vendor/chromiacast/Cargo.toml --features discovery
cargo clippy --locked --manifest-path LocalConnector/cast-sink/vendor/chromiacast/Cargo.toml --features discovery --all-targets -- -D warnings
cargo fmt --manifest-path LocalConnector/cast-sink/vendor/chromiacast/Cargo.toml --check
```

Nova still refuses a busy receiver before LAUNCH. Cast has no atomic idle-check-and-
launch primitive here: a different sender racing that preflight is a separate protocol
limitation. Teardown always addresses the exact owned session ID, never a replacement
session ID. Receiver launch correlation, physical A/V and firmware idle/backdrop policy
remain hardware qualification, not claims established by these tests.
