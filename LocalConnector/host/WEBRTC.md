# Optional direct sender

`NOVA_DISPLAY_WEBRTC=1` opts the renderer supervisor and its worker into direct RTC. Leave it unset to retain the existing serialized worker and HTTPS WebM path. Relay and Android must independently opt in and advertise capability. Enabling this in an already running worker requires a separately approved restart; this change does not restart services.

The private capture extension sends its actual captured audio and video tracks through `RTCPeerConnection` with VP8 and Opus codec preferences. WebM remains the compatibility transport. Starting an RTC offer stops the current WebM encoder; starting a new WebM recording closes RTC. The shared capture tracks survive transport closure so fallback can reuse capture. Static and animation profile bitrate/framerate ceilings also apply to RTP senders, while WebRTC owns congestion control. These ceilings do not establish measured quality or capacity.

The Rust supervisor retains all pairing tokens and the host lease. SDP crosses only the private worker IPC and authenticated relay signaling endpoints, never authored-page globals, persisted state, or logs. RTC control uses a separate bounded relay poll queue so a long-running canvas mutation cannot consume the negotiation deadline. Opt-in workers dispatch at most eight IPC requests concurrently, with canvas operations still protected by the seat mutex and stream/display/RTC operations serialized by a transport mutex. Flag-off dispatch is unchanged.

ICE uses no configured STUN or TURN servers. Gather candidates for at most three seconds, then send one bounded SDP offer (128 KiB maximum). Same-LAN reachability can work; NAT/firewall traversal across arbitrary networks is not promised. An incomplete gather or unreachable direct route must fall back to HTTPS on the receiver. Negotiation closes after 15 seconds, disconnected peers after 2.5 seconds, and lack of authenticated native keepalive after 35 seconds. Native signaling polls every 500 ms and submits statistics every five seconds. HTTP calls have five-second timeouts; private RTC IPC has seven-second timeouts. Shutdown joins the coordinator; outstanding native calls can delay completion until their timeout. Receiver-driven reconnection creates a new attempt; stale callbacks and IDs cannot close a replacement.

Sender statistics include outbound RTP bytes, encoded video frames, selected candidate types/protocol, and candidate-pair RTT where reported. They exclude SDP, candidate addresses and credentials. Receiver decode/render counters remain unknown on the sender. Candidate-pair RTT is not display latency; connected state is not proof of decoded or presented frames. The receiver must provide first-frame/freshness evidence.

## Isolated validation

From the repository root:

```sh
node LocalConnector/host/tests/rtc.test.mjs
node LocalConnector/host/tests/stream-profile.test.mjs
cargo test --locked --manifest-path LocalConnector/cli/Cargo.toml
NOVA_DISPLAY_WEBRTC=1 cargo test --locked --manifest-path LocalConnector/cli/Cargo.toml --test host_lifecycle
```

Sender unit tests use synthetic peer connections and cover actual track identity, codec/profile selection, bounded SDP, sanitized stats, generation fencing, finite timers, and preserving tracks for fallback. Native fixtures exercise private IPC admission and flag gating without Chrome or live devices. Embedded-extension tests verify the RTC helper is packaged before capture code. Real-browser signaling/decoding integration and Android build checks are separate; none establishes physical-frame performance, WAN traversal, or production capacity.

The isolated native fixture uses explicit `NOVA_DISPLAY_PRESENTATION_ORIGIN` for its loopback appliance. `NOVA_ORIGIN` continues selecting the control deployment and does not change the renderer URL. The explicit appliance override retains the existing presentation URL allowlist; unrelated remote origins and credentials are rejected.

Operator-provided STUN/TURN settings are optional. Ephemeral TURN credentials enter only the private capture extension, never authored pages. See [NAT traversal](../../docs/webrtc-nat-traversal.md) for deployment approvals and isolated real TURN tests.
