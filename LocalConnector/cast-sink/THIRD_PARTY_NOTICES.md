# OSS selection and pins

This helper reuses protocol and container libraries, not Chrome's Cast route or tab-mirroring APIs. No RTP implementation is copied into Nova.

| Reused component | Exact version / upstream source | License |
| --- | --- | --- |
| [Chromiacast](https://github.com/pronkproject/chromiacast/tree/65a398c7fe1b0b65c5fe9e3455f047eae5b50631) | `=0.3.1`, vendored with Nova ownership patch; crate VCS SHA `65a398c7fe1b0b65c5fe9e3455f047eae5b50631`; only `discovery` feature | MIT; included Open Screen root certificates carry BSD-3-Clause notices |
| [webm-iterable](https://github.com/austinleroy/webm-iterable/tree/116d5917dcfeb190335b85177a66751ec2084d6a) | `=0.7.1`; crate VCS SHA `116d5917dcfeb190335b85177a66751ec2084d6a` | MIT |
| [ebml-iterable](https://crates.io/crates/ebml-iterable/0.7.1) | `=0.7.1`, pinned by webm-iterable | MIT |

Original license texts and Chromiacast's full upstream notices are preserved in [licenses/](licenses/). Optional Android TV and unverified authentication features are **not enabled**. Cargo.lock pins the dependency graph and registry checksums; Chromiacast resolves to the checked-in `vendor/chromiacast` path, never a registry fallback. Its original MIT license, notices, manifests, lockfile and VCS metadata are also preserved there. The nested upstream `.github` directory is archival and is not an active Nova workflow. Other dependencies (Tokio, bytes, serde, serde_json, libc and test-only tempfile) retain their own package licenses; this is source integration, not a new distributed binary archive. A future binary release must bundle the complete transitive notice set.

## Upstream blocker resolved: owned application teardown

The base [control implementation](https://github.com/pronkproject/chromiacast/blob/65a398c7fe1b0b65c5fe9e3455f047eae5b50631/src/control/mod.rs) populated `known_apps` from every receiver application and sent STOP to all of them on Close or command-channel EOF. Nova now uses a [vendored patch](vendor/chromiacast/NOVA_PATCH.md): observed apps remain available for events, but only correlated successful launches create owned sessions. Close/Drop/EOF stop only owned session IDs. Status disappearance, replacement (including transport reuse), or transport closure revoke ownership. Explicit stop checks ownership and removes it before sending; foreign/stale stop is a no-op.

The patch deliberately requires a launch response request ID and nonempty session/transport IDs, and rejects adoption of an already observed foreign session. Upstream's ambiguous no-request-ID fallback is disabled. Firmware compatibility with that stricter rule is a separate hardware check. Nova still refuses all busy receiver statuses before launch; there is no takeover flag. A competing sender racing the idle preflight cannot be made atomic by this protocol, but cleanup never targets the replacement session ID.

The live backend gate is removed after the framed-peer ownership regressions and Nova admission/cancel/dry-run tests pass locally. The nine ownership tests exercise real framed control messages and public status/launch/stop/close/Drop paths without a physical receiver. [README](README.md) documents the host-to-sink recipe and local commands. Remaining Ultra negotiation, audible audio, motion, startup trim, lip-sync, latency and congestion qualification are separate from ownership proof. No upstream issue/PR has been sent by this task. No tab mirroring / no CAF HTML changes.
