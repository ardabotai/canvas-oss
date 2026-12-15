# Host live A/V (macOS, Linux, Windows)

Canvas's rendering work belongs in Chrome. Native `nova-cast` captures **one owned tab's live picture and audio** and produces an ongoing VP8/Opus WebM stream. Default capture is **1920×1080 at 30 fps**, realtime VP8 starting at a **10 Mbps** ceiling, with 48 kHz stereo Opus at 128 kbps unchanged. It uses Chrome tabCapture, WebCodecs `VideoEncoder`/`AudioEncoder` and a small live WebM writer in the embedded extension, controlled through a private CDP pipe (`--remote-debugging-pipe`). The capture extension is embedded in the binary. There is no JPEG frame transport, HLS playlist, desktop capture, microphone input, Cast chooser or Play click. Product install is the Rust `nova-cast` binary plus Chrome.

This is **path B** (headless Cast Streaming, Seat B). Headed pairing (path A: tab / phone / CAF QR → claim_canvas) does not use this helper. Seat A for draft review remains Playwright 1.63.0 against a private previewURL; do not invent other backends.

This host producer admits a private local VP8/Opus WebM stream for consumers on the same computer. Unix uses a domain socket; Windows uses loopback TCP named in `live.port`. Chrome is auto-detected from well-known macOS/Linux/Windows paths or `NOVA_HOST_CHROME`. Process-group cleanup signals only the owned Chrome tree while that child is still alive (Unix PGID is not killed after exit; Windows uses a Job Object). The [native Cast Streaming sink adapter](../cast-sink/README.md) consumes that stream and can deliver to an idle, user-selected Cast receiver (dry-run is local; live start uses owned-session teardown and busy-receiver refusal). Windows ships the same Rust mDNS browse; a host firewall can hide advertisements — if discover is empty, pin the receiver address. Physical Ultra playback remains a separate qualification step. Agents drive capture/sink lifecycle through native JSON CLI (`nova-cast`) or local stdio MCP. Native nova-cast 0.4.0+ launches Chrome, binds the Streaming canvas (`host_start` → `bindHost` → `binding.screenID`) and accepts stream- canvas IDs. This directory ships only the Chrome extension (`extension/`). Legacy CAF `connect_screen` remains an alternate local path, not Streaming.

## Setup and use

Use an awake computer and Chrome for Testing (or Google Chrome). Tested with Chrome for Testing **154.0.8037.58**. Do not install Node:

```sh
cargo build --release --manifest-path LocalConnector/cli/Cargo.toml
export NOVA_CLI="$PWD/LocalConnector/cli/target/release/nova-cast"
export NOVA_HOST_CHROME='/absolute/path/to/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

# Product presentation: hosted Canvas (pairing QR + canvas). Loopback only for smokes.
printf '%s' '{"sessionID":"studio","presentationURL":"https://nova.ardabot.ai/appliance","mode":"headless"}' | "$NOVA_CLI" host_start
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_status

# Binary live stream, usable before the producer stops. ffplay is optional.
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_stream | ffplay -autoexit -i pipe:0
# Or consume the same ongoing stream with another decoder/tool:
# ... host_stream > /private/local/path/live.webm

printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_stop
```

`host_start`, `host_status` and `host_stop` use JSON stdin/stdout. **`host_stream` emits only binary WebM on stdout; errors go to stderr.** Agents paint with discover then `render(screenID)` using the discovery Cast UUID; these host commands stay in the code layer and also accept that same `targetID`. `sessionID` is the local 32-hex form of that id (or a legacy 1–32 name), not a second device identifier. Each session accepts one consumer. A second consumer is rejected with a stderr JSON error and a nonzero exit; it never succeeds with empty stdout. Admission timeout, malformed admission, or a recorder that closes without media also fail nonzero with empty stdout and destroy the helper socket so the process exits. Health failure publishes `recovering`/`failed` before the old capture is closed, so matching `ensure` and `host_stream` cannot succeed against a retiring host. Reconnecting creates a new WebM header/timeline. Repeating start with the same configuration is idempotent. A changed source/mode requires stop, then start; conflicting settings never silently reuse a different presentation. Start during teardown waits for the dying worker or fails with `host_stopping`; it does not return success for a session being destroyed.

`presentationURL` admits only the exact product URL below or a clean `http://127.0.0.1` fixture path, with no userinfo, query, fragment, `/agent` or `/preview` capability. **Product Cast Streaming always uses** `https://nova.ardabot.ai/appliance` so the TV shows the normal Canvas pairing QR, then agent canvas. Hosted `/appliance` skips Turnstile (cast launch-ticket admission) so headless capture is not blocked by “Verify you are human”. CAF `/cast?boot=…` query URLs are intentionally rejected; use a clean path. Loopback fixtures remain for lifecycle/e2e smokes only. This slice does not reuse CAF sender credentials, automate provider login, or capture a private preview URL. Existing app/agent controls update the hosted source in place; the stream carries those updates. The lifecycle smoke proves capture with a live loopback color change.

Default mode is `headless`. `"mode":"hidden"` selects a dedicated off-screen window; that mode is available for further qualification, not a tested hidden-window guarantee. No existing browser profile is attached. Each recovery gets a fresh private profile; cookies and provider sessions are not retained in this slice.

`NOVA_LOCAL_STATE_DIR` selects session storage (default `~/.nova-local`). `NOVA_HOST_HELPER` is a disposable test override that execs a binary, not Node. Production `host_start` launches Chrome from this binary. No downloads occur during start.

## Lifecycle and boundaries

The owned browser outlives the CLI client. Status distinguishes `starting`, `capturing`, `streaming`, `recovering`, `failed` and `stopped`. Raw-track counters and frame ages describe capture. `bytesStreamed` counts bytes written to the consumer socket; it does not prove decoding, audible playback or TV paint. Stop waits for cleanup and reports `stopping` if cleanup is still underway.

`host_start` never fails silently. A worker that never becomes ready fail-closes with a structured JSON error: `error` (stable code), `reason`, `timedOut`, `recoveryAttempts`, `videoCaptured`, `audioCaptured`, and `zeroFrames`. `host_start_timeout` and `host_worker_timeout` always include those fields. When Chrome never committed the appliance URL (Kitchen: headless `--remote-debugging-pipe` with no command-line URL, Preferences had no `nova.ardabot.ai`, counters stayed 0), the visible `reason` is `appliance_page_never_loaded` and `timedOut` names `appliance_navigation` or `chrome_debug_pipe`. `capture_target_mismatch` is reported when more than one tab matches the presentation. After the worker exits, `host_status` keeps that failed snapshot (`last-status.json`) instead of reporting a silent `stopped` once the unix socket is gone.

Chrome is launched with the admitted `presentationURL` so navigation starts with the process, not only via a later CDP `about:blank` target. Tab capture waits for that exact URL; it does not assume the active tab is the appliance.

Recovery retries only when a retry can load the page and capture. Mid-capture failures (`capture_stalled`, `capture_failed`, `capture_target_lost`, track/encoder/pipe/backpressure) get up to two automatic relaunches. A debug-pipe timeout before any frames gets one relaunch. `appliance_page_never_loaded` and `capture_target_mismatch` fail closed without spinning empty Chrome processes every ~20s. After terminal failure, stop and start the session to retry.

Host errors (CLI/MCP `error` codes; additive `reason` / `timedOut` travel beside them):

| Code | Meaning |
| --- | --- |
| `host_start_timeout` | `host_start` waited for capturing and the worker never became ready. Includes `reason`, attempt count, and frame counters. |
| `host_worker_timeout` | CDP/debug-pipe or worker socket timed out. When no frames were captured, `reason` is `appliance_page_never_loaded`. |
| `appliance_page_never_loaded` | The admitted appliance URL never committed. Do not treat this as a silent wedge. |
| `capture_target_mismatch` | Tab query found the wrong number of presentation tabs. |
| `capture_stalled` | Capture opened but frames stopped. Recoverable. |
| `host_start_failed` | Chrome/extension/profile spawn failed. Not retried. |
| `host_stopping` | A start arrived while the previous worker was tearing down. |

Two automatic retries recover browser/track failures that are classified recoverable. Recovery closes the old output; consumers must reconnect for the new WebM header rather than concatenate unrelated timelines. Slow consumers are disconnected at a 1 MiB socket backlog. The extension bounds pending chunk callbacks and rejects oversized chunks. Encoder generations prevent late callbacks from leaking into a new consumer.

Control/media use a Unix socket under a 0700 directory with 0600 socket permissions. Chrome debugging stays on an inherited pipe. No LAN HTTP/WS server, public tunnel, source URL, frame contents or credentials appear in status/log output. Stale-worker detection checks liveness but never kills a PID read from disk. Normal stop closes only the owned browser and removes its temporary profile. System sleep, lock-screen capture, worker hard-kill/orphan cleanup, long-duration thermal behavior, protected media and actual A/V synchronization/latency remain separate gates.

### Encoder and A/V clock

The extension encodes with **WebCodecs** rather than MediaRecorder because a live Cast sender must be able to (a) emit a keyframe when the receiver reports picture loss and (b) lower or raise video bitrate under congestion; MediaRecorder supports neither mid-recording. Video is realtime VP8 with a keyframe on demand plus a 10 s safety-net interval; Opus uses 20 ms frames, and the encoder's own `OpusHead` (pre-skip) is used when it matches the channel layout.

Chrome 154 exposed different raw audio/video timestamp origins, so raw track timestamps are never compared directly. Each track is mapped onto one recording clock with `offset = min(arrival − timestamp)` over a 2 s calibration window, then frozen. Residual skew is the difference in *minimum* capture→callback latency between the tracks (typically a few ms; see the unit test). This replaces MediaRecorder's internal synchronization, so **physical lip-sync remains a hardware qualification item**, as before.

The muxer writes unknown-size Segment/Clusters with non-laced SimpleBlocks, opens a cluster at every video keyframe (and at most every 5 s), and keeps per-track timestamps strictly monotonic. `host/tests/mux-fixture.mjs` produces a golden file that the Rust sink demuxes in `cast-sink/tests/media.rs`, pinning both ends of the contract.

### Encoder control back channel

After admission the consumer may send newline-delimited JSON on the same private socket: `{"command":"keyframe"}` or `{"command":"bitrate","videoBitsPerSecond":N}` (clamped to 1–10 Mbps). Commands apply only to that consumer's encoder generation, are rate limited (keyframe ≥100 ms, bitrate ≥250 ms apart) and any other or oversized line closes the consumer. They cannot navigate, script or reach anything but the owned encoder. `host_stream` consumers simply never write.

Native code does not implement RTP/RTCP; VP8/Opus WebM bytes are demuxed into access units by the sink, never sent as Cast RTP.

Hardware-free checks: `node --test LocalConnector/host/tests/capture.test.mjs` (muxer, OpusHead, clock mapping). Developer browser smoke of the real encoders without tab capture or a receiver: `node LocalConnector/host/tests/encoder-browser.mjs --playwright Web/node_modules/@playwright/test` (needs `pnpm --dir Web install`; set `NOVA_HOST_CHROME` to use a specific Chromium).

Appliance pairing keeps compositor motion even when the headless document reports hidden, so a static QR page is less likely to stall `tabCapture` and trigger spurious recovery. Remaining stalls still fail closed: the host recovers, then the connector supervisor rebinds and restarts the sink.

## Validation

Hardware-free (no Chromecast/TV):

```sh
cargo test --manifest-path LocalConnector/cli/Cargo.toml
```

Unit tests require no TV/browser. A leftover host→sink harness under `LocalConnector/cast-sink/tests/` is developer-only and not an install or agent path. Not claimed: physical Ultra delivery, a 30-minute heavy Art Blocks benchmark, sub-500-ms viewer latency, provider/DRM compatibility, hosted-owner admission, or persistent authenticated browser sessions.

## Browser seats

`host_start` through native `nova-cast` binds the exact owned `/appliance`
page, privately saves claim recovery material before claiming, verifies a
`get_canvas` round trip and returns `binding.screenID`, `canvasID` and
`hostGeneration`. Canvas tools use that `stream-…` screenID. Receiver IDs, local
session names and hosted canvases are separate identities. Legacy CAF grants are
never overwritten. The owner token remains in Chrome; the agent token remains
in a 0600 per-generation host record. Only a private binding capability is saved
in the connector store; it is not returned to MCP clients.

Fresh-profile recovery intentionally loses the page's workspace and drafts.
The long-lived Rust MCP supervisor rebinds the **same** `stream-…` screenID to the new
`hostGeneration` and fail-closed restarts a wanted sink (stop the old sender,
then `start` with the remembered target after the native idle recheck). Ultra
must not keep consuming a stale generation. If rebind fails, the sink stays
stopped. Old generation `host_observe`/`host_input` fail closed. Native
`nova-cast __sink_run start` still exits on host EOF when no connector supervisor is
running. This does not claim published-state migration.

`get_canvas` includes component versions and `media.slots`. `host_observe`
requires the binding identities, current revision, component ID/version and
media slot. It returns a slot-only bounded JPEG, viewport/DPR, clip, observation
ID and generation. `host_input` consumes that observation within five seconds
for a slot-relative CSS-pixel click or allowed media key. There is no general
text input, arbitrary evaluation, navigation, browser attachment or exposed
CDP port. Exact operation IDs deduplicate input. Dispatch is not playback proof;
unknown outcomes must not be retried under a new ID.

The trusted appliance bridge shares the canvas execution lock, so host input
and remote publication/navigation cannot run concurrently. Pairing, private UI,
provider credential fields, stale page/frame/viewport and unbound sessions are
rejected. Browser recovery/stop invalidates observations. Screenshots use the
existing presentation Page and never compete for the sole media stream.

Hardware-free checks: `cargo test --manifest-path LocalConnector/cli/Cargo.toml`.
None of those prove YouTube, authenticated providers, physical picture/audio, or
turnkey native-download packaging. The hosted Web changes must be deployed
separately before the production binding works.
