# Native Android cloud receiver

Tested on Skylight 150-CAL / D156, Android 12, RK3566, 1920×1080. Native
Android owns pairing, QR, fullscreen playback and maintenance. The app contains
no browser engine: the selected computer runs headless Chrome, captures VP8 video
and Opus audio, and uploads WebM through https://canvas.ardabot.ai. The display
only decodes the forwarded stream. No host LAN address, inbound port or VPN is
required.

The display registers a private installation identity with Canvas. Its unclaimed
QR rotates every ten minutes; an active session remains paired. The QR links the
[agent skill](https://canvas.ardabot.ai/display/agent), which requires choosing a
rendering computer and routes all screen actions through the native CLI.

```sh
curl -fsSL https://canvas.ardabot.ai/display/install.sh | sh
canvas display-connect --screen kitchen --pairing-file /private/display-photo.png --computer USER_SELECTED_COMPUTER
canvas display-status --screen kitchen
canvas display-tools
```

Keep NOVA_LOCAL_STATE_DIR consistent when selecting a dedicated installation.
CLI setup installs/checks Chrome and starts an outbound supervisor. Linux user
systemd sessions receive an enabled service. The computer must remain on. See
[the full skill](../../DisplayRelay/SKILL.md) for private previews, publication,
editing, data updates, interaction, status and disconnect.

Five quick top-left taps open maintenance, including Disconnect, Android Settings
and exit to Android home. Disconnect stops playback immediately, revokes agent,
host and media access, and shows a fresh QR. If offline, a persisted pending flag
keeps the display disconnected, including across restarts, until Canvas confirms
revocation. Tokens never enter QR codes or shared storage. HTTPS redirects are
disabled and Android system certificate validation is used.

Select Canvas as Android’s default HOME app for startup after power cycling.
Installation does not replace firmware. Optional maintenance exit uses Fossify
Home. ADB provisioning of a host address is no longer needed; the old LAN
receiver and example nova-skylight.service are historical prototype artifacts.

## Relay migration in 1.15 (version code 16)

When the relay explicitly rejects a session poll or disconnect with HTTP 401
and the Canvas `unauthorized` error, the receiver registers again with its
existing installation key. It saves the replacement registration before
retrying the rejected request once. Registration attempts are limited to one
per minute while running. Timeouts, server failures and unrelated HTTP errors
leave the registration alone. A pending disconnect stays pending until the
relay confirms the reset. A fresh relay still requires a new agent pairing.

For release qualification, use an idle test receiver with a disposable relay.
Test both a stale session and a pending disconnect across a relay reset.
Verify that the receiver shows a new QR only after the reset succeeds, then
check pairing, playback and disconnect. Retain the production signing identity
and application data during upgrades. Unsigned test builds cannot upgrade a
signed installation.

## Build

Build with JDK 17, Gradle 9.4.1, AGP 9.2.1, Android SDK platform android-37.0 and build-tools 36.0.0:

```sh
JAVA_HOME=/path/to/jdk ANDROID_HOME=/path/to/sdk GRADLE=/path/to/gradle ./build.sh
```

APK: app/build/outputs/apk/debug/app-debug.apk. minSdk 26, targetSdk 32. For verification without creating signing keys, use the temporary unsigned-debug init script documented in [Android verification](../../docs/verification/android-build-2026-10-26.md). A release
signing/distribution pipeline is not configured. Keep signing keys outside Git.

The stream ceiling is 1920×1080 at 30 fps; static content can send fewer frames.
The Android receiver measures its usable PlayerView after overlapping system bars
and cutouts are padded. It reports the existing Web display contract on layout,
inset, density and orientation changes and every session heartbeat. Container and
viewport are CSS-equivalent pixels (usable Android pixels divided by density,
rounded once to Chrome's integer logical viewport); DPR is Android density and
physicalDpi remains null. Screen is contextual, not the usable area.

The relay keeps measurements per authenticated device, coalesces updates and
replays them on host connection/idle/control delivery. The owned Chrome page is
resized in place with the same logical viewport, screen and DPR; agent-browser
inspection/screenshots target that captured page. Agent status exposes dimensions
only after the host acknowledges application; stale acknowledgements fail.
Resizing retains the document and component state, closes the old WebM and starts
a fresh header automatically. Media3 retains the last picture while reconnecting.
Video pixels may be downscaled to the encoder ceiling, preserving aspect ratio
(to even-pixel rounding); logical layout and screenshot DPR are not downscaled.
Responsive CSS reflows without agent regeneration. Fixed-size drawing code still
needs its own ResizeObserver, as on the web. Old receivers with no report retain
the legacy 1920×1080 default. Install the matching relay, native host and APK before
claiming adaptive behavior; reporting alone cannot resize an old host.
Media3 reconnects after EOF/errors and requires a fresh WebM header for each
connection. Relay backpressure and deadlines bound buffering. Decoder counters
log rendered/dropped frames without credentials.

Validation:

```sh
cargo test --manifest-path ../cli/Cargo.toml
cargo clippy --manifest-path ../cli/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path ../cli/Cargo.toml --check
node --test ../../DisplayRelay/test/relay.test.mjs
node --test ../host/tests/capture.test.mjs
./build.sh
```

Cloud verification on 2026-10-23: native QR → CLI claim on render-host → private
1920×1080 preview inspected → publish paint receipt → hardware VP8/Opus decode.
The device’s media socket connects to Canvas’s public HTTPS address. The old LAN
service was stopped and its firewall rule removed while cloud playback continued.
Fresh official Chrome for Testing installation and owned headless capture were
also exercised. Physical audio confirmation is separate from decoder evidence.

Named CLI screens keep each display’s pairing, browser and stream independent.
