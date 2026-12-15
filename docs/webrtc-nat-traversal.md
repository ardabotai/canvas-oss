# Configurable NAT traversal

The relay can supply operator-controlled STUN URLs and coturn-compatible TURN
REST credentials to the paired native receiver and leased native host. All defaults
remain empty. The dashboard and agent control/status APIs never receive this data.
The persistent TURN shared secret stays in the relay and TURN server. Only temporary
username/password pairs reach the host's private capture extension and Android.

ICE uses the standard `all` transport policy, preferring reachable direct candidates
while permitting TURN. TURN carries media bandwidth when selected; it does not make
relay traffic free. HTTPS WebM remains the compatibility path after a failed attempt.
A selected `srflx`/`prflx` pair is evidence of NAT traversal for that tested path; a
selected `relay` candidate proves TURN use, not direct-media savings.

## Operator configuration

No request body or authored page may select these values. Set only on DisplayRelay:

- `NOVA_DISPLAY_ICE_DEVICE_IDS`: JSON array of explicitly approved paired device IDs.
  Required when any external ICE server is configured. Other devices receive empty
  ICE settings, preserving the limited rollout and denying them TURN credentials.
- `NOVA_DISPLAY_STUN_URLS`: JSON array, at most four `stun:` or `stuns:` URLs.
- `NOVA_DISPLAY_TURN_URLS`: JSON array, at most four `turn:` or `turns:` URLs.
  Optional `?transport=udp` or `?transport=tcp`; TLS TURN requires TCP.
- `NOVA_DISPLAY_TURN_SECRET_FILE`: existing private regular file (mode 0600/0400),
  readable by the container's node user. Mount read-only; never put its contents in
  Compose, source, CLI arguments, logs, dashboards or a release report. ASCII secret
  length 32–256; use the same approved secret for coturn REST authentication.
- `NOVA_DISPLAY_ICE_POLICY`: defaults to `all` (direct-first). `relay` is an
  explicit operator diagnostic mode requiring TURN; it applies only to allowlisted
  devices. Use briefly to verify actual physical TURN, then restore `all`. It
  intentionally consumes TURN media bandwidth and never changes network settings.
- `NOVA_DISPLAY_TURN_TTL_SECONDS`: 600–86400, default 3600.

Malformed configuration stops relay startup with a generic error. Test configuration
before replacing the running service. No external STUN provider is silently enabled.
Auth responses use no-store. Receiver opens are limited to six per minute per
paired device/network principal; TURN-side quotas remain necessary across networks. A stable HMAC-derived device suffix avoids exposing device identity and makes
coturn aggregate its per-user allocation quota across attempts and expiry times; the password is the coturn REST HMAC-SHA1, not the persistent shared secret.
The authenticated paired receiver can obtain credentials, so TURN quotas, bandwidth
limits, peer-address restrictions and abuse monitoring are required at the server.
Pairing revocation stops Canvas signaling immediately, but a previously issued TURN
credential may remain usable until expiry. Secret rotation invalidates all such
credentials and requires a coordinated controlled rollout.

## Lifetime and compatibility

Android creates its peer only after the authenticated open response supplies the final
ICE configuration; it does not switch an already-created peer into relay-only mode.
The bounded diagnostic probe reports fixed startup/failure stages without SDP or credentials.

Both clients consume configuration before SDP gathering. Gathering is bounded to
five seconds per configured endpoint, within the existing 15-second attempt timeout;
slow/unreachable ICE services fall back to HTTPS. This transport does not trickle
late candidates. A server that does not answer within that budget may be unavailable
even if reachable later. No unbounded wait or per-frame signaling is introduced.

The relay supplies a relative renewal timer two minutes before TURN credential
expiry. The receiver fences it to the current attempt and starts a fresh authenticated
connection, ordered after closing the old session. Failure uses HTTPS. The relay
also retires an unrenewed attempt one minute before expiry. This is bounded session
renewal, not seamless ICE restart; a brief playback gap is possible, including for
direct sessions configured with TURN. Old receivers cannot renew and will fall back
at expiry; update the receiver before enabling TURN.
Test renewal before extending to unattended fleets. Old relays omit the optional
field and new clients use host candidates. Old clients ignore it and retain their
existing HTTPS fallback. Existing pairing, generations and lease checks are unchanged.

## Reproducible isolated verification

```
node --test DisplayRelay/test/*.test.mjs LocalConnector/host/tests/rtc.test.mjs
python3 DisplayRelay/test/turn-policy.py --turn-server-binary /tmp/coturn/bin/turnserver
cargo test --manifest-path LocalConnector/cli/Cargo.toml
# Temporary SDK, no physical install:
gradle -p LocalConnector/android-receiver :app:testDebugUnitTest :app:assembleDebug
# Build official coturn 4.7.0 separately in /tmp; no system installation needed.
NOVA_HOST_CHROME=/path/to/chrome CANVAS_TEST_BINARY=/path/to/nova-cast \
  node LocalConnector/host/tests/native-rtc-e2e.mjs \
  --turn-server-binary /tmp/coturn/bin/turnserver --out /tmp/turn-e2e.json
```

The optional coturn fixture binds loopback, creates temporary credentials under a
private temporary directory, forces both native sender and Chromium receiver to use TURN, verifies
selected relay candidate, decoded video and audio PCM, then verifies HTTPS fallback
and reconnection. It destroys the fixture and temporary files. Its deliberate
`allow-loopback-peers` setting is **test-only and must never reach production**.
Default harness mode still verifies direct capture with no external ICE servers.
Neither mode establishes Android TURN, arbitrary NAT behavior, WAN routing, speaker
audibility, or production capacity.

## Production approval and rollout prerequisites

Read-only inspection found no TURN container, service, known coturn config, or
ICE-related runtime setting on the current DigitalOcean host. No production setup
has been changed by this implementation. A concrete limited pilot option is coturn
on the existing host, separate from the HTTP relay, with:

- Explicit authorization to create/store one persistent REST shared secret and
  mount it read-only into both services, without printing/exporting it.
- Explicit authorization for a bounded TURN service and public TCP/UDP 3478 plus
  UDP relay ports 49160–49200; inspect existing firewall management before proposing
  exact commands. Do not replace existing rules. HTTPS fallback covers networks
  requiring TURN/TLS on 443 until separately planned.
- No anonymous TURN, no CLI, no multicast/loopback/private/link-local/tailnet peer
  destinations; deny server-management endpoints; bounded allocation/user quotas,
  memory/CPU and bandwidth. Validate restrictions with negative tests.
- Existing Droplet outbound billing still applies to TURN media; no new paid
  service or machine is implied. Do not promise an unknown allowance or cost cap.

These are proposed actions, not performed actions. Provider choice and final
security configuration must be approved before live setup. Code/CI/security review
must pass on the exact release head before any host/APK/relay deployment. Preserve
current images, private state backups, approved display content and signer/pairing identity.

For actual WAN qualification, run sender and receiver on genuinely separate
networks with existing authorized access. Do not change the user's network settings
or count LAN/tailnet connectivity as WAN proof. Record selected candidate types,
video progression/drop counters, audio PCM/output, setup time, HTTPS byte delta,
TURN allocation byte counters, forced failure/reconnect and credential renewal.
Restore the approved dashboard and confirm ongoing rendering. If no separate test
path is available, report that gate as unrun, not passed.

References: [WebRTC RTCIceServer](https://www.w3.org/TR/webrtc/#rtciceserver-dictionary),
[coturn configuration/REST authentication](https://github.com/coturn/coturn/blob/master/README.turnserver).

## Recorded local results (2026-10-27)

`verification/webrtc/turn-loopback-e2e.json` records real coturn 4.7.0 (commit
678996a52954ddc7a44afd9f72f5b5c647e41083), native host capture and Chromium decode.
Both sender relay-candidate gathering and selected receiver `relay` were asserted.
Video frame callbacks and nonzero decoded audio PCM passed, as did the real
unanswered-offer timeout, decoded HTTPS fallback and fresh TURN reconnection.
Zero **HTTP relay media** bytes in TURN cases does not mean zero TURN media bytes.
The separate no-ICE direct fixture also passed. These short runs are integration
smoke checks, not a WAN or endurance benchmark. Android build and 22 JVM unit tests
passed; Android TURN playback and scheduled renewal are not yet physically tested.

The real coturn policy fixture also verifies invalid/expired credential rejection,
private destination denial, and per-device quota aggregation across credentials
with different expiry timestamps, plus the global allocation cap.

### coturn 4.7 peer-range pitfall

Keep the independent IPv6 egress guard. For coturn's IPv6 peer deny list, use sixteen
ranges with nonzero one-byte minima and an all-ones maximum:

```python
import ipaddress
for i in range(16):
    print("denied-peer-ip=" + str(ipaddress.IPv6Address(1 << (8*i)))
          + "-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")
```

Do not use `::` as the lower bound: coturn treats that unspecified address as an
unbounded minimum, and address-family ordering then matches IPv4 peers too. A single
`::1` minimum is also insufficient because coturn compares IPv6 bytes independently;
it misses addresses ending in byte zero. The sixteen ranges cover every nonzero IPv6
address, and coturn rejects the all-zero peer itself. Keep private IPv4 deny ranges
and the guard restricting self-relay to the approved UDP port range. Verify positive
public IPv4 permission and negative protected destinations; allocation alone does not
prove media forwarding. The real-coturn test also rejects IPv6 peers including trailing
zero addresses on the IPv4-only allocation (policy rejection or family mismatch).
