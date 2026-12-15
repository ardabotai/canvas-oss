# Direct-first media pilot

This adds optional VP8/Opus WebRTC media while retaining authenticated HTTPS WebM.
Pairing and control remain on the existing relay. The relay, native host and Android
receiver must all opt in; an old client or any disabled flag keeps HTTPS.
STUN/TURN configuration is optional and empty by default. See
[configurable NAT traversal](webrtc-nat-traversal.md) for credential handling, tests
and separate infrastructure approval requirements. Without configured ICE servers,
direct connections require reachable host candidates (for example a shared LAN);
HTTPS remains the bounded compatibility fallback.
Do not advertise zero relay bills or general WAN direct success from this pilot.

## Validation evidence

`verification/webrtc/browser-e2e.json` records a local Chromium 153 run using the
production sender helper and capture encoder, authenticated relay signaling, real
RTP encoding/decoding, video-frame callbacks and received audio PCM. Static and
animated 640×360 canvas/tone workloads each ran about 3.5 seconds. The relay media
byte counter stayed zero during all direct cases; selected candidates were host/host
UDP. HTTP signaling bytes still exist. A deliberately unanswered offer reached the
real relay deadline, HTTPS WebM then decoded at 640×360, followed by direct reconnect.
`verification/webrtc/native-e2e.json` additionally exercises the actual Rust
`display_run` supervisor, private IPC and Chrome tab capture, with a real unanswered
sender deadline, decoded HTTPS fallback and subsequent direct reconnect. The native
fixture serves a temporary loopback appliance and temporary pairing identities.
These are smoke tests, not capacity, WAN, Android or physical-speaker evidence.
RTT is not source-to-panel latency. Native renderer first-frame confirmation does
not establish continuing presentation freshness; unavailable counters remain null.

Reproduce from the repository root after installing the locked Web dependencies:

```sh
node --test DisplayRelay/test/*.test.mjs
node --test LocalConnector/host/tests/rtc.test.mjs
NOVA_HOST_CHROME=/path/to/chrome node LocalConnector/host/tests/rtc-e2e.mjs --out /tmp/rtc.json
NOVA_HOST_CHROME=/path/to/chrome node LocalConnector/host/tests/native-rtc-e2e.mjs --out /tmp/native-rtc.json
```

The harness uses temporary identities, local ports and a separate browser; no live
renderer, device or production relay is involved. See the sender and Android
`WEBRTC.md` documents for unit/build checks and implementation boundaries.

## Review-gated rollout and rollback

1. Require completed code and security review plus CI on the exact final PR head.
   Record merged SHA and build artifacts from that source. Do not deploy an
   unreviewed worktree or treat absent reviews as success.
2. Inspect the existing deployment and save image IDs, configuration hashes and
   private state backups without printing credentials. Preserve the shared relay
   device volume and Canvas volumes. Export/save the currently approved display
   dashboard through the existing board workflow before any host or frame change.
3. Deploy the relay with the feature flag off first using CanvasDeploy's existing
   authorized workflow. Verify health, pairing continuity and HTTPS media. Keep
   the previous image and exact service configuration for rollback.
4. Update the host and APK through the existing service/signing workflow. APK code
   12 retains package identity; sign on the existing signing host and verify signer
   matches the installed APK. Never export the signing key, clear app data or reset
   pairing. Retain the installed APK for an authorized in-place rollback; check
   downgrade constraints before rollout.
5. Opt in the relay and host with `NOVA_DISPLAY_WEBRTC=1`, and the receiver with
   Boolean `canvas_webrtc=true` on its existing MainActivity intent. Record the
   paired session's ICE types, decoded frames, first-render callback, actual audio,
   startup and recovery times, and relay byte deltas for identical workloads.
6. Test timeout, disconnect, native decode failure where safely reproducible,
   reconnection, flag disable and restored approved display content. Record which
   paths are LAN, WAN, physical or synthetic. Never infer audible output from RTP.
7. If validation fails, set receiver preference false to return to HTTPS, disable
   host/relay flags, and restore prior images/binary through the recorded rollback.
   Restore the approved dashboard and verify ongoing media and data freshness.

Production deployment access and physical E2E remain gates. New TURN credentials,
paid infrastructure or firewall/security changes require a separate decision.
