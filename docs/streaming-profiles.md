# Measured streaming profiles

The existing owned host exposes an explicit workload selector:

```sh
printf '%s' '{"sessionID":"my-session","profile":"static"}' | canvas host_profile
printf '%s' '{"sessionID":"my-session","profile":"animation"}' | canvas host_profile
```

The command also accepts the existing discovery targetID/screenID aliases through
CLI/MCP. It affects only that host session. No page, pairing or device is changed.
Animation is the unchanged default ceiling: 30 fps / 10 Mbps. Static caps output
at 5 fps / 2 Mbps. Audio stays at 128 Kbps; tracks still capture continuously for
freshness supervision. Static is an explicit choice because motion cannot be
inferred reliably from captured-frame arrival. Do not use it for fluid animation.
The selection survives stream reconnection and in-process Chrome recovery, but
is intentionally not persisted across a full host restart.

Every one-second sample measures queue drops, pending binding submissions and
encoder callback latency. Two consecutive pressured samples halve the target
frame rate (floor 2 fps). Five healthy samples restore at most 5 fps (animation)
or 1 fps (static), bounded by the selected ceiling. This controller responds to
local encoder pressure only; it does not infer network congestion from bitrate
or claim end-to-end adaptation. Existing receiver-requested bitrate limits are
preserved and cannot be raised by a profile change. Tests pin hysteresis, bounds,
stale-generation handling, reconnect counters and reader/encoder cleanup.

`host_status` exposes `streamMetrics` from the owned extension, sampled once a
second with `sampledAtUnixMs`:

- `videoCaptured`, `videoEncoded`, `videoDropped` (encoder queue pressure), and
  `videoThrottled` (intentional profile skips) have distinct meanings.
- `lastVideoFrameAgeMs` measures time since a captured frame arrived;
  `lastEncodedFrameAgeMs` measures time since encoder output. Neither proves that
  a physical screen displayed the frame. Read their sample timestamp too.
- `encodeLatencyMs` measures the last input submission to WebCodecs callback using
  the same monotonic clock. It is not glass-to-glass latency.
- `encodedBytes` counts mux output; `deliveredBytes` and
  `deliveryBitsPerSecond` count bytes submitted through the host binding. That
  binding is one-way, so `bindingSubmissionLatencyMs` is local scheduling and
  submission time, **not** a host acknowledgement or network RTT.
- Top-level `bytesStreamed` and `consumerBitsPerSecond` count successfully written
  bytes to the private stream consumer. Rate sampling resets on reconnect.
  Neither counter includes transport overhead or establishes receiver delivery.
- `rendererMainThreadBusyPercent` is a delta of CDP TaskDuration/Timestamp in the
  encoder page. It excludes worker/hardware encoder CPU and the source page.
  `processCpuPercent` is unknown. Missing telemetry stays null.
- `receiverRenderedFrames`, `receiverDroppedFrames`, and `endToEndLatencyMs`
  remain null in capture telemetry. Receiver reports, if available, must be
  evaluated separately with their own freshness and compatibility.

The private control plane accepts only `static` or `animation`; unapproved page
content cannot call these extension globals. Closing/replacing an admitted stream
closes encoders, clears buffers/timers and fences old callbacks. Disposing capture
also cancels track readers and stops tracks. Metrics contain no URLs or credentials.

## Reproducible synthetic benchmark

```sh
node --test LocalConnector/host/tests/capture.test.mjs LocalConnector/host/tests/stream-profile.test.mjs
node LocalConnector/host/tests/stream-benchmark.mjs --seconds 5 --out /tmp/stream-report.json
```

Pass `--playwright /path/to/playwright` and `NOVA_HOST_CHROME` if using an existing
runtime. The benchmark starts an ephemeral loopback HTTP server, a disposable
Chromium profile and synthetic canvas/WebAudio streams. It uses the production
WebCodecs encoder and WebM muxer, checks reconnects, then closes pages, tracks,
audio contexts, the browser and server. No live renderer or device is involved.
Both scenes redraw at the same cadence to isolate workload/profile costs. The
static scene holds text/geometry fixed; animated changes color and position.

On render-host, Chromium 153.0.8010.12, four five-second cases produced:

| Workload | Profile | WebM bytes | Average Kbps | Encoded video frames | Renderer main-thread busy |
|---|---|---:|---:|---:|---:|
| Static | Animation | 196,324 | 314.1 | 147 | 9.00% |
| Static | Static | 122,258 | 195.6 | 25 | 7.02% |
| Animated | Animation | 425,981 | 681.6 | 149 | 8.08% |
| Animated | Static | 165,300 | 264.5 | 25 | 6.84% |

The static profile reduced bytes 37.7% in the static case and 61.2% in the animated
case, trading motion cadence for bandwidth. Last-sample encode latency was
1.7–2.5 ms and queue drops were zero in all four cases. These short samples support
keeping static opt-in and animation the default; they do not establish device
quality, total CPU savings, network behavior, or controller behavior under actual
remote congestion. Pressure/hysteresis is regression-tested with synthetic inputs.
Raw observations: `docs/verification/stream-benchmark-2026-10-26.json`.

The existing `viewport-e2e.mjs` additionally exercises profile selection through
the real native CLI while receiving VP8/Opus, checks status metrics, and changes
viewport/reconnects using a separate temporary state directory. Run it after
building `LocalConnector/cli/target/debug/canvas` with real Chrome and an isolated
synthetic audio output. Physical frame verification remains a rollout step.
