# Native Cast Streaming sink — experimental

This crate is folded into native `nova-cast` 0.4.0+. Agents use `nova-cast probe` / `sink_start` / `sink_status` / `sink_stop`. Foreground sink remains `nova-cast __sink_run start`. `NOVA_SINK` is a fake-executable override for harnesses. The crate still consumes the [headless producer](../host/README.md)'s admitted VP8/Opus WebM, demuxes complete encoded access units with their shared timestamps, and sends them through Chromiacast's native Cast Streaming sender. WebM bytes are **not** Cast RTP. A standalone `nova-cast-sink` binary can still be built from this crate for leftover tests; it is not on the install path.

**Live start is enabled.** The previous `live_backend_blocked_upstream_session_ownership` gate is removed with a [vendored Chromiacast ownership patch](THIRD_PARTY_NOTICES.md#upstream-blocker-resolved-owned-application-teardown). Teardown only STOPs sessions launched by this connection; foreign observations never confer ownership, and replacement revokes it. Busy receivers still return `cast_receiver_busy`: only the explicit idle allowlist, currently Chromecast Backdrop (`E8C28D3C`, the firmware idle/ambient screen), is displaceable. Empty or Backdrop-only status permits Cast Streaming LAUNCH; any non-idle or unknown app (including YouTube, Netflix, other mirroring or Canvas CAF), even alongside Backdrop, blocks launch and protects other senders. Local tests and real-browser dry-run prove the producer/adapter path; they do not prove physical receiver playback.

**No tab mirroring / no CAF HTML changes.** No Chrome CDP Cast/tab-mirroring API or Cast Console path is used. Chromiacast's `APP_MIRRORING` is the firmware Cast Streaming application, not Chrome tab mirroring. Discovery, authenticated sessions and RTP/RTCP remain in Chromiacast OSS.

**Use your own Cast display.** Live mode supports explicitly selected Ultra, Nest and third-party Cast receivers; firmware compatibility is still separately qualified. There are no household defaults or device bans. Always discover and probe before launch. Only empty or Backdrop-only status is idle; on busy, stop the workflow without takeover, retries or a different-device fallback.

## Complete Mac host → sink recipe

Requires Rust stable, Chrome for Testing (or Google Chrome), and an awake logged-in computer on macOS, Linux, or Windows. Do not install Node. Run from the repository root. Use the same `NOVA_LOCAL_STATE_DIR` (default `~/.nova-local`).

```sh
cargo build --locked --manifest-path LocalConnector/cli/Cargo.toml
export NOVA_CLI="$PWD/LocalConnector/cli/target/debug/nova-cast"
export NOVA_HOST_CHROME='/absolute/path/to/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

# Product presentation: hosted Canvas pairing + canvas (clean URL, no query).
# Loopback HTML is for harness/smokes only — never for product Cast Streaming.
printf '%s' '{"sessionID":"studio","presentationURL":"https://canvas.ardabot.ai/appliance","mode":"headless"}' | "$NOVA_CLI" host_start
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_status

# Foreground sink; consumes real A/V without any LAN discovery or device calls.
printf '%s' '{"sessionID":"studio","dryRun":true}' | "$NOVA_CLI" __sink_run start
```

`presentationURL` accepts the exact product URL below, the legacy Nova appliance URL for compatibility, or a clean `http://127.0.0.1` fixture path, with no userinfo, query, fragment, `/agent` or `/preview` capability. **Product casts always use** `https://canvas.ardabot.ai/appliance` (pairing QR, then agent instructions and platform canvas on hosted Canvas; `/appliance` skips Turnstile via cast launch-ticket). Do not pass CAF cache-bust URLs like `/cast?boot=6` — the host rejects query strings; use the exact product `/appliance` URL. Other hosted paths, including `/` and `/cast`, are rejected. Loopback smoke HTML is for local harnesses only. `host_stream` exposes the same live WebM for other consumers, but do **not** pipe it into `sink start`: the sink admits the host by session ID (Unix `live.sock` on macOS/Linux, loopback TCP `live.port` on Windows). Close ffplay/other `host_stream` consumers first; the host allows one consumer.

`start` stays in the foreground, emitting JSON lifecycle records. In another terminal with the same environment:

```sh
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" __sink_run status
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" __sink_run stop
# Wait for foreground sink's final stopped record and successful exit.
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_status
# Host survives sink stop. Stop it explicitly when finished:
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_stop
```

`stop` acknowledges `stopping`; the foreground process's final record and exit status confirm local cleanup. `inactive` alone does not confirm receiver state or successful teardown. SIGINT/SIGTERM also stop the sink. Host EOF still fails the foreground native sink. The long-lived Rust MCP supervisor (`nova-cast mcp`) then rebinds the canvas screen and fail-closed restarts a wanted sink after owned teardown and the native idle recheck, so Ultra never keeps a stale `hostGeneration`. If rebind fails, the sink stays stopped. There is no busy-policy takeover, retry-on-busy, or foreign-session STOP. A stop during host admission releases the socket and lease promptly. During live launch/negotiation, the bounded operation is retained so a successful launch can be cleaned up before exit.

The foreground record preserves the initiating send/control error even when teardown also fails. Its `cleanup` object separately records `senderShutdown`, `applicationStop`, `connectionClose`, `confirmed`, and an error when unconfirmed; all three teardown steps are attempted against the owned session. `runOutcome`, `stopRequested` and `reachedSending` distinguish an intentional stop after sending from a failure followed by cleanup. Unconfirmed teardown still exits 1.

Connection failures preserve the initiating launch/negotiation error alongside structured cleanup outcomes, even before a `Sink` is returned. A failed LAUNCH reply cannot confirm that the receiver remained idle; without an owned app handle, application teardown stays unconfirmed. Failures before acquiring resources require no corresponding teardown. While connection/sending is active, cleanup is pending; only a terminal foreground record can confirm completion.

**Nest Hub Max cleanup caveat:** the earlier Demo Display run reported `cast_cleanup_unconfirmed` without identifying the failed teardown step; the separate step outcomes now distinguish sender shutdown, application stop and connection close. A missing or failed stop/close acknowledgment cannot establish whether the receiver stopped; do not infer a firmware cause or playback from it. Keep the owned teardown attempts and report uncertainty explicitly instead of masking an earlier failure or declaring a clean stop. The adapter logs only fixed error codes and step outcomes, not raw receiver responses.

## Host → sink leftover developer harness

Not the product install. Agents use `nova-cast` 0.4.0 plus Chrome only — do not install or run Node, npm, `setup.sh`, or `cli.mjs`. A leftover in-tree harness under `LocalConnector/cast-sink/tests/` can still drive the native debug CLI (`NOVA_CLI_BIN`) and `__sink_run`; it is optional developer evidence, not an agent path.

Default mode does no discovery or LAN traffic. Live opt-in still requires an explicit idle-receiver selector (`NOVA_CAST_E2E_TARGET_NAME`, `NOVA_CAST_E2E_TARGET_ID`, or `NOVA_CAST_E2E_ADDRESS`) and writes optional JSON to `NOVA_CAST_E2E_RESULT`. Unless `NOVA_CAST_SINK_BIN` is set, the harness uses the same binary's `__sink_run` entry. It uses a disposable private state directory, and one shared session ID. It serves a token-free `http://127.0.0.1` presentation with a moving square, elapsed timer and 880 Hz tone, and explicitly starts the host in headless mode. The sink admits the private host stream directly; no `host_stream` pipe is involved. It requires rising video **and** audio counters across timed status samples, checks the sink's final `stopped` record and zero exit, checks that the host survives with its consumer released, then explicitly stops the host. JSON includes each child command's stdout/stderr and exit code, status samples and cleanup evidence. `NOVA_CAST_E2E_RESULT` optionally writes that same JSON to a file whose parent already exists.

Live mode requires at least one of `NOVA_CAST_E2E_TARGET_NAME`, `NOVA_CAST_E2E_TARGET_ID`, or `NOVA_CAST_E2E_ADDRESS`; none has a default. Multiple selectors must all match the same unique discovered device. The harness calls native `probe` using the discovered ID and selected address, authenticates the ID against device metadata, and records idle/busy status. Busy, unknown status, missing/ambiguous discovery or authentication failure exits before host startup or sink start. The native sink rechecks busy status on its launch connection. No protocol primitive makes the check and launch atomic; avoid simultaneous starts.

**Soak.** With `NOVA_CAST_E2E_SOAK_SECONDS=1800` the live run keeps sending after the thresholds pass, samples sink status every 5 s and records `live.soak`: effective video/audio frame rates, any interval without A/V growth (a stall), states seen, reconnects, keyframe requests/sent, bitrate min/max/last, RTT p50/p95 and peak retransmit ratio. The soak passes only with growth in every interval, no state other than `sending`/`reconnecting`, and at most two reconnects; otherwise the harness stops its own session and exits 3 with `soak_failed`. A soak is sender-side evidence: it does not prove visible playback or measure action-to-glass latency, which still needs a camera on the TV.

At most one live `start` follows a successful dry-run. The harness requires `sending`, timed growth, and video **>45** plus audio **>45**, then status/stop/host_stop. Exit codes: **0** passed (or dry-only passed), **1** local harness/dry-run/cleanup failure, **2** `cast_receiver_busy`, **3** live discovery/target/authentication/launch/negotiation/send blocker. Busy or failed starts never retry or relaunch. SIGINT/SIGTERM request cleanup of this private session only; unconfirmed cleanup retains its state directory in the evidence.

For this sender milestone only, `passed_with_cleanup_caveat` is allowed when both counters exceed 45 with timed growth in `sending`, explicit sink stop is acknowledged, the foreground reports an intentional stop with only `cast_cleanup_unconfirmed`, the host releases its consumer and stops cleanly, and the state directory is retained. JSON records the caveat and `cleanup.error`; the harness still exits **1**, never silently succeeds or deletes unconfirmed state. A preceding sender/control failure, missing threshold, early exit or host cleanup failure remains a failed milestone. This exception proves neither receiver teardown nor physical playback.

After spawning a live start, the harness deletes private state only with an explicit final `stopped`/`failed` record containing `cleanup.confirmed=true` and no cleanup uncertainty. Missing/truncated final output (including death after `sending`), absent confirmation and unconfirmed launch/negotiation teardown all set `cleanup.error=cast_cleanup_unconfirmed`, retain state and exit **1**, even if host shutdown succeeds or the sink exits zero. These P1 paths are covered by hardware-free child fixtures; no new hardware run is required for this fix.

Synthetic examples. Use the IDs, addresses and names from your own discovery results.

| Display | `NOVA_CAST_E2E_TARGET_ID` | `NOVA_CAST_E2E_ADDRESS` | `NOVA_CAST_E2E_TARGET_NAME` |
| --- | --- | --- | --- |
| Demo Ultra | `111111112222f333a444555555555555` | `192.168.50.10:8009` | `Demo TV` |
| Demo Nest Hub Max | `2222222233339444b555666666666666` | `192.168.50.11:8009` | `Demo Display` |

`receiverPlaybackProven` stays false: negotiation and rising sender counters do not establish visible or audible playback. Physical A/V, sustained delivery and controlled replacement-session survival remain separate qualification. The owned-session protocol tests establish teardown targeting without contacting hardware.

**Ultra one-shot result (2026-10-01): PASS**, final **83 video / 46 audio**, after discovery and a Backdrop-only idle probe. Exactly one live start; explicit sink stop confirmed all three teardown steps, host consumer released, host_stop clean, exit 0. No cleanup caveat; `receiverPlaybackProven=false`.

**Latest one-shot Nest Hub Max result (2026-10-01, cleanup follow-up): PASS**, final **88 video / 48 audio**, explicit stop and all three teardown steps confirmed. Host consumer released, host_stop exit 0, final host status stopped; harness exit 0. One preceding dry-run passed at 87/49. P2 cleanup retention/exit handling and initiating-error precedence are fixed and covered by 20 harness fixtures plus native tests. Exactly one live start, no retry, discovery, tab mirroring or Ultra contact. No cleanup caveat needed; `receiverPlaybackProven=false`.

## Agent instructions: third-party devices, discover → probe → host → sink

This helper is **path B** (headless Cast Streaming on macOS, Linux, or Windows). It is not required when the user already has Canvas open in a tab, on a phone, or on a Cast CAF appliance QR (**path A**: claim_canvas / hosted MCP). Legacy CAF `connect_screen` (receiver C7FCF205) is a different local path, not Streaming.

Product agents use **discover, then one `render(screenID)`** with the discovery Cast UUID. Probe, host start, appliance load, tab capture and sink start/recover run inside that call. Do not invent a second device id. The sequence below is the code-layer / sink-helper chain, not extra tools the product agent must call between discovery and paint.

Use native `nova-cast` plus Chrome (auto-detected or `NOVA_HOST_CHROME`) for capture/sink lifecycle. Do not install Node. Native nova-cast 0.4.0+ `host_start` launches Chrome, binds the Streaming canvas and returns `binding.screenID` (`stream-…`); JSON CLI and `nova-cast mcp` accept those IDs. Foreground sink is `nova-cast __sink_run`. Windows mDNS browse may need a firewall allow; if discover is empty, pin `address` (and optional `targetID`). For a user-requested live Streaming session:

1. Run `discover` and select the user's receiver by its unique advertised name, ID or address. Never pick the first device. Advertisements are untrusted; ID selections are checked against authenticated device metadata.
2. Run `probe` with the same selector. This authenticates, reads receiver status and closes only its own connection. It sends no LAUNCH or STOP and needs no host/session. `state:busy` means **exit without takeover or retry**, including YouTube, other senders, unknown apps or Backdrop mixed with another app. Only `state:idle` (empty or Backdrop `E8C28D3C` only) may proceed. Any probe error also blocks launch.
3. Start a host with product presentation `https://canvas.ardabot.ai/appliance` (token-free HTTPS; no query/fragment). Loopback URLs are for harness/smokes only. Then start the sink in the foreground using that host's `sessionID` and your chosen selector. The sink always rechecks status immediately before LAUNCH. Do not use Chrome/CDP tab mirroring or change CAF HTML.
4. Poll local sink `status`; record `sending` and both counters. Request `stop` only for your own session, wait for the foreground terminal record and exit, then verify the host consumer was released and call `host_stop`. Do not issue arbitrary receiver STOPs or stop another sender. Retain uncertainty if owned cleanup is unconfirmed; never infer receiver playback from counters.

Example using your own discovered name (requires `jq` to quote shell values safely):

```sh
printf '%s' '{}' | "$NOVA_CLI" __sink_run discover
# Set this to the unique advertised name from discovery, not a household default.
export CAST_TARGET_NAME='My TV'
jq -n --arg name "$CAST_TARGET_NAME" '{targetName:$name}' | "$NOVA_CLI" __sink_run probe
# Inspect the response: proceed ONLY for ok:true and state:idle.
# Busy/error means end this workflow; do not run the commands below.
printf '%s' '{"sessionID":"studio","presentationURL":"https://canvas.ardabot.ai/appliance","mode":"headless"}' | "$NOVA_CLI" host_start
jq -n --arg name "$CAST_TARGET_NAME" '{sessionID:"studio",targetName:$name}' | "$NOVA_CLI" __sink_run start

# In another terminal sharing NOVA_LOCAL_STATE_DIR:
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" __sink_run status
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" __sink_run stop
# Wait for the foreground sink's final record and successful exit.
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_status
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_stop
printf '%s' '{"sessionID":"studio"}' | "$NOVA_CLI" host_status
```

For `probe` and live `start`, supply one of `targetName`, `targetID`, or `address`, or `address` plus `targetID` for a pinned endpoint with identity verification. Copy values from `discover`. Addresses must be private/link-local, port 8009; name resolution must be unique. The address selector bypasses repeated mDNS resolution in the native helper, so run the initial discovery explicitly; the e2e harness enforces discovery even for address pins. No first-device fallback exists. A dry-run with any target is rejected. `probe` reports receiver status; `status` reports your local sink session and cannot substitute for `probe`.

When `discover` finds no screens, its result includes `diagnostics`: counts of private/other IPv4 interfaces and of advertisements seen, resolved and filtered (non-private address, non-8009 port, invalid ID, speaker/group), plus stable `hints` codes with explanations (`no_private_lan_interface`, `multiple_networks_or_vpn`, `no_advertisements_heard`, `advertisements_not_resolved`, `receiver_on_non_private_address`, `only_audio_or_group_devices`, `pin_receiver_address`). Diagnostics never include addresses, interface names, device names or IDs. Agents should relay the explanation and offer an address pin rather than guessing a device.

Busy diagnostics expose at most 16 eight-character hexadecimal app IDs and redact other values. LAUNCH naturally displaces Backdrop; no preliminary STOP is sent. Uncorrelated launch replies, failed authentication/identity and unsupported encoder constraints fail closed. Teardown tracks exact owned session IDs and never substitutes a replacement session. Keep hardware compatibility review separate from local tests; a sender smoke is not proof of visible/audible playback.

Host start is fail-closed. `host_start_timeout` / `host_worker_timeout` include `reason` (for Kitchen, `appliance_page_never_loaded` when the appliance URL never committed), `timedOut`, `recoveryAttempts`, and zero-frame counters. Recovery does not spin empty Chrome relaunches when navigation never started. `sink_start` surfaces that same host diagnosis instead of a generic `host_not_ready`. See [host errors](../host/README.md#lifecycle-and-boundaries).

## Media and lifecycle boundaries

- Private IPC in a 0700 owned directory: Unix `control.sock` / `live.sock`, or Windows loopback TCP named in `control.port` / `live.port`, plus a per-session OS lock. Duplicate starts fail. No PID read from disk is killed; stale sockets and port files are removed only under the lock.
- Bounded host admission preserves WebM bytes coalesced with the admission line. Streaming EBML parsing uses `webm-iterable`, without seeking or whole-file spooling.
- Supports one VP8 video and one 48 kHz mono/stereo Opus track, mapping family 0, non-laced SimpleBlocks, up to 1920×1080, and a 1 MiB tag/frame cap. Unsupported codecs/layouts, malformed media and non-monotonic timestamps fail explicitly.
- The offer matches the host encoder: up to 10 Mbps VP8, 1920×1080, 30 fps, 128 kbps Opus, 400 ms target delay. Both tracks must be accepted. A receiver `maxBitRate` between 1.5 Mbps and 10 Mbps becomes the adaptation ceiling instead of failing. Constraints below the encoder's resolution, frame rate, audio or delay requirements, a cap below 1.5 Mbps or a `minBitRate` above the ceiling still fail before media enqueue (`cast_encoder_constraints_unsupported`); there is no silent transcoding or scaling.
- A 16-item queue applies backpressure. Shared media timestamps map to one monotonic clock. CodecDelay shifts the shared timeline rather than independently zeroing tracks. Opus duration comes from the TOC; startup pre-skip/trim and physical lip-sync remain qualification work.
- Live sending retains the pending encoded frame when its track has unacknowledged frames spanning more than one second of media. It polls pressure every 20 ms without draining the bounded parser queue, then enqueues that same frame once pressure clears. A single 10-second deadline covers pressure polling and enqueue acknowledgment (`cast_backpressure_stalled`); partial relief above the soft limit never extends it. Stop signals and receiver/control failures remain responsive while waiting. Original A/V timestamps are preserved; live timeline lag is bounded at 12 seconds to accommodate the wait, while dry-run keeps its existing two-second limit and does not query sender pressure.
- **Keyframe recovery.** Video `NeedsKeyFrame`/`PictureLoss` no longer ends the session: the sink asks the host encoder for a keyframe over the [back channel](../host/README.md#encoder-control-back-channel) (bursts coalesced, resent every second while unanswered). A request unanswered for 6 s fails with `encoder_keyframe_unavailable`. Every new Cast session waits for a keyframe; earlier video deltas are dropped (counted in `droppedAwaitingKeyframe`), never sent as orphaned dependencies.
- **Bitrate adaptation (AIMD, `src/adapt.rs`).** Once a second the sink samples video sender statistics. Retransmitted/sent packets >5 %, in-flight media >75 % of the receiver's acceptable window, or ≥2 keyframe requests in the tick multiply bitrate by 0.7 (≥2 s apart, floor 1.5 Mbps). Five consecutive clear ticks (<1 % loss, <40 % pressure, no keyframe requests) raise it by 10 % (≥5 s apart) up to the negotiated ceiling. Status exposes `videoBitrate`, `videoBitrateCeiling`, `bitrateChanges`, `rttMs`, `retransmitRatio`, `inFlightPressure`, `nackCount`, `keyframeRequests` and `keyframesSent`.
- **Bounded reconnect (`src/recovery.rs`).** Only sender-transport failures (`cast_receiver_timeout`, `cast_sender_failed`, `cast_enqueue_failed`, `cast_backpressure_stalled`) are eligible, at most twice per 10 minutes with 1 s then 3 s backoff. The sink first performs full owned teardown; if it is unconfirmed there is no relaunch. The new session goes through the same `Sink::connect` path, including the idle recheck, so a busy receiver (another sender or the user took over) ends the run with the original error and `reconnectError`. Control closure (`cast_control_closed`: receiver app stopped, connection closed, another sender) is never reconnected. While connecting or backing off, host media is drained and discarded so the host never drops the consumer. Status shows `state:"reconnecting"`, `reconnects` and `lastReconnectError`. There is still no fallback to another target and no relaunch while busy. After host recovery, the long-lived connector supervisor fail-closed starts a **new** sink session only after owned teardown and the idle recheck.
- No source URLs, frames, offer encryption keys or raw upstream errors are logged. No LAN media server, credentials, provider access or alternate capture path is introduced.

## Hardware-free local validation

Run on this Mac; local qualification remains required independently of GitHub Actions. No new active Actions workflow is added. Never put `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]` or `skip-checks` in commit messages, because the `pr-check` workflow is a required status check.

```sh
cargo test --locked --manifest-path LocalConnector/cast-sink/vendor/chromiacast/Cargo.toml --features discovery
cargo clippy --locked --manifest-path LocalConnector/cast-sink/vendor/chromiacast/Cargo.toml --features discovery --all-targets -- -D warnings
cargo fmt --manifest-path LocalConnector/cast-sink/vendor/chromiacast/Cargo.toml --check
cargo test --locked --manifest-path LocalConnector/cast-sink/Cargo.toml
cargo clippy --locked --manifest-path LocalConnector/cast-sink/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path LocalConnector/cast-sink/Cargo.toml --check
cargo test --locked --manifest-path LocalConnector/cli/Cargo.toml
cargo build --locked --manifest-path LocalConnector/cast-sink/Cargo.toml
node --test LocalConnector/host/tests/capture.test.mjs LocalConnector/cast-sink/tests/e2e-harness.test.mjs
```

A leftover Node fixture file remains under `tests/` for developers. It is not an install or agent path.

The vendor suite uses a fake framed control peer to inspect STOP messages for foreign, failed-launch, owned-launch, replacement, explicit-stop and Close/Drop/EOF cases. Canvas tests cover fragmented WebM, timestamps/delay, malformed admission, absolute admission deadlines, stop/SIGINT/SIGTERM in both dry and live admission, duplicate starts, receiver constraints and both tracks through the OSS packetizer using an in-memory transport. A loopback connection test verifies live authentication is reached without enabling unverified authentication. None of these contacts a physical receiver.

The real-browser smoke runs two host → native CLI → sink dry-run start/stop cycles without restarting the producer. It checks both A/V counters, bounded consumer release, and host survival. This proves WebM-to-adapter delivery; the synthetic in-memory packetizer test separately proves OSS packet emission, neither proves receiver decoding. The host's separate lifecycle smoke checks decoded A/V and producer recovery. The e2e harness fixture suite checks dry-only isolation, successful live orchestration, busy/authentication failure without retries, identity mismatch, explicit selectors for Ultra/kitchen/third-party devices, discovery/probe ordering, busy preflight with zero starts, conflicting/ambiguous/missing targets, and no-target refusal using fake executables (`NOVA_CLI_BIN` and `NOVA_CAST_SINK_BIN`); those fixtures provide no hardware evidence.
