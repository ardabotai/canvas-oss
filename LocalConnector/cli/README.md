# nova-cast native CLI

Native `nova-cast` 0.4.0 supports JSON CLI and stdio MCP (`nova-cast mcp`) on macOS, Linux, and Windows. The MCP tool names, descriptions and input schemas are embedded in the binary: discovery/legacy CAF, catalog render, drafts/preview/publish, canvas interaction, host observe/input, Chrome capture and the Cast Streaming sink. Native host_start launches Chrome, binds the hosted appliance and returns binding.screenID; canvas tools accept those stream- IDs. Install is one Rust `nova-cast` 0.4.0 binary plus Chrome (auto-detected or `NOVA_HOST_CHROME`). There is no Node, npm, `setup.sh`, or `cli.mjs` path. State lives in `~/.nova-local` (override with `NOVA_LOCAL_STATE_DIR`). Windows mDNS browse may need a firewall allow; pin a receiver address if discover is empty.

## Install (preferred)

macOS/Linux, without sudo:

```sh
curl -fsSL https://downloads.ardabot.ai/install.sh | sh
```

Windows x64, in PowerShell:

```powershell
irm https://downloads.ardabot.ai/install.ps1 | iex
```

The installer verifies the archive against both `latest.json` and `SHA256SUMS`, installs in a user directory and updates user PATH. Refresh the shell, then run `nova-cast --version` and `nova-cast --help`. Current source version is 0.4.0; the installer selects the published release. Missing Chrome prints a hint but does not fail installation; install Chrome/Chromium or set `NOVA_HOST_CHROME` before Streaming.

See [the agent skill](../SKILL.md) for JSON stdin examples, exact failure messages, supported discovery protocols, headed pairing and teardown. Discovery implements Google Cast only, not AirPlay, DLNA or separate Canvas appliance discovery. CLI options are top-level `--help` / `--version`; per-command help flags are not implemented. Manual archive details and installer overrides are in [downloads documentation](../../Distribution/downloads/README.md).

Stop Streaming with `sink_stop` followed by `host_stop`, using the selected discovery ID as the JSON `screenID`. `disconnect_canvas` separately revokes the canvas grant; it does not replace playback teardown.

## Build

```sh
cargo test --manifest-path LocalConnector/cli/Cargo.toml
cargo build --release --manifest-path LocalConnector/cli/Cargo.toml
# binary: LocalConnector/cli/target/release/nova-cast
```

Release-style archives (used by CI):

```sh
./LocalConnector/cli/script/package.sh
```

GitHub Actions (`.github/workflows/cast-cli.yml`) tests on Linux and builds:

- `x86_64-unknown-linux-gnu`
- `aarch64-apple-darwin`
- `x86_64-apple-darwin`
- `x86_64-pc-windows-msvc`

Publishing to `downloads.ardabot.ai` is still manual: download the workflow artifacts, then:

```sh
python3 Distribution/script/package-native-cli.py --bin-dir ./artifacts
# wrangler deploy from Distribution/downloads (see Web/deploy/README.md)
```

`package-native-cli.py` writes native-only `latest.json` (`native.binaries`, version 0.4.0, Chrome requires — no Node archive/requires), extra checksums, `index.html`, and `downloads/public/SKILL.md` from `LocalConnector/SKILL.md`. Preferred archive names: `nova-cast-VERSION-aarch64-apple-darwin.tar.gz`, `nova-cast-VERSION-x86_64-apple-darwin.tar.gz`, `nova-cast-VERSION-x86_64-unknown-linux-gnu.tar.gz`, `nova-cast-VERSION-x86_64-pc-windows-msvc.tar.gz`. Do not wrangler-publish from CI; that step stays manual (see Web/deploy/README.md).

## Agent JSON contract

Headed pairing (path A) does not use this CLI: the user already has Canvas open and shares a QR/link, or uses hosted OAuth MCP.

Streaming (path B) and legacy CAF share discovery; they are not the same launch. The agent-facing Streaming path is discover → render(`screenID` = discovery Cast UUID). Probe, host_start, appliance load, tab capture and sink start/recover run inside that render. Do not invent a second device id. Native host_start remains the code-layer/CLI primitive that launches Chrome and binds the canvas (`bindHost` → `binding.screenID`).

```sh
export NOVA_CLI=/absolute/path/to/nova-cast
export NOVA_HOST_CHROME='/absolute/path/to/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
"$NOVA_CLI" list_screens </dev/null
"$NOVA_CLI" discover </dev/null
# Path B — after the user selects this idle receiver and approves replacing playback:
printf '%s' '{"screenID":"UUID_FROM_DISCOVERY","slug":"weather","operationID":"paint","expectedRevision":0}' | "$NOVA_CLI" render
# Legacy CAF (alternate, receiver C7FCF205):
# printf '%s' '{"screenID":"UUID_FROM_DISCOVERY","confirmed":true}' | "$NOVA_CLI" connect_screen
# printf '%s' '{"screenID":"UUID_FROM_DISCOVERY"}' | "$NOVA_CLI" get_canvas
```

`screenID` is 8-4-4-4-12 hex from Cast mDNS, including version nibbles such as `f` and `9`. Failures are `{ "ok": false, "error": "<message>" }` and, when known, `"code"` (`receiver_did_not_start`, `pairing_timeout`, `launch_error`, `invalid_endpoint`, `receiver_unconfigured`, `missing_ticket`, `cast_failed`). Host start/worker timeouts are never bare: they add `reason`, `timedOut`, `recoveryAttempts`, `videoCaptured`, `audioCaptured`, and `zeroFrames`. Additive host reasons include `appliance_page_never_loaded` (Chrome never committed the appliance URL) and `capture_target_mismatch`. Pairing codes, claim keys, control tokens, launch tickets are never printed. Private preview URLs are returned in agent tool results to enable review; never copy them into chat or diagnostic logs.

Environment: `NOVA_ORIGIN` (default `https://nova.ardabot.ai`), `NOVA_LOCAL_STATE_DIR` (default `~/.nova-local`).

Mac Cast Streaming product presentation is always `https://canvas.ardabot.ai/appliance` (hosted Canvas pairing QR + canvas). Do not use loopback smoke HTML or query URLs like `/cast?boot=6` for product casts; see `LocalConnector/cast-sink/README.md`.

## Mac-rendered live A/V

`host_start` launches Chrome from this binary (embedded tabCapture extension + private CDP pipe), privately binds the exact product appliance and returns binding.screenID. Chrome (`NOVA_HOST_CHROME`) is required; Node is not. `NOVA_HOST_HELPER` remains a disposable test override only. `host_stream` on JSON CLI preserves binary stdout; MCP writes a capped snapshot to a new private outputPath (existing files are refused). The folded [cast-sink](../cast-sink/README.md) still enforces discovery selectors, native idle recheck and owned teardown. Foreground sink is `nova-cast __sink_run start`; `sink_start` starts a detached Rust supervisor and retains terminal cleanup after exit. `NOVA_SINK` remains a fake-executable override for harnesses.

MCP watches only sessions explicitly used by that process. Host generation changes rebind the same screen ID and restart a wanted sink only after confirmed owned teardown; busy clears restart intent. One-shot JSON CLI reconciles on status/canvas calls. Neither opening MCP nor listing saved screens adopts unrelated running sessions. Unknown mutation outcomes are never automatically retried.

## MCP and local parity tests

Configure command `/absolute/path/to/nova-cast` with args `["mcp"]`. Tools use the same JSON arguments as CLI. No Node CLI/Python runtime is needed for MCP, schema validation, discovery, legacy CAF or canvas routing.

```sh
cargo test --locked --manifest-path LocalConnector/cli/Cargo.toml
cargo clippy --locked --manifest-path LocalConnector/cli/Cargo.toml --all-targets -- -D warnings
```

`forget_screen` accepts `{"screenID":"SAVED_SCREEN_ID","confirmed":true}` to remove one local saved screen (Cast or stream ID). It does not contact the receiver or revoke the hosted grant. State is read and atomically written under the connector lock with file mode 0600. Missing IDs return `forgotten:false`.

The schema snapshot is `LocalConnector/cli/schema/mcp.json`, compiled into the binary with `include_str!`. Tests use disposable state, fake helpers and private IPC; they never contact receivers. Do not install Node or npm.

## Remaining gaps

- This crate implements CAST-v2 + mDNS directly (pychromecast-equivalent: `_googlecast._tcp`, TLS :8009, custom namespace `urn:x-cast:ai.ardabot.nova`). Hardware discovery/launch is not covered by unit tests.
- After Web `/cast` CAF-before-React **and** hello-retry is deployed, verify on a real Chromecast: `discover` → user-confirmed `connect_screen` → `get_canvas`. If Ultra unloads (`receiver_did_not_start` / `app_id=None`), inspect the TV, `reset_launch`, and confirm the published receiver boots CAF before hydration. If the app stays on C7FCF205 but `connect_screen` returns `pairing_timeout`, hello/authorize/pair did not finish; confirm live `/cast` has boot marker 6, this CLI retries hello until a state message with pair, and the timeout lists `nova_message` / `authorize` / `pair`. `nova_message=True` `authorize=False` means the TV is not asking for the ticket.

## Dual path

| Path | When |
|------|------|
| Headed QR/tab/phone / hosted MCP | User already has Canvas open; no local CLI |
| Native `nova-cast host_start` / `sink_start` | Bound LAN TV + canvas (Chrome + this binary) |
| Native `nova-cast mcp` | Tool discovery and calls over stdio |
| Legacy CAF `connect_screen` (C7FCF205) | Alternate local receiver-rendered launch |

## Cloud canvas displays and multiple screens

Canvas core is an agent-controlled HTML/CSS/JavaScript canvas. The native display
only decodes 1080p video and audio; the selected computer executes the page.
Premade/community interfaces are optional source packages.

```sh
canvas display-connect --screen kitchen --pairing-file /private/photo.png --computer SELECTED_COMPUTER
canvas display-screens
canvas display-draft --screen kitchen --file /private/page.html --title "My canvas"
# Privately inspect the returned screenshot, then publish that exact version.
canvas display-publish --screen kitchen --draft RETURNED_ID --version 1 --review visual
canvas display-script --screen kitchen --file /private/update.js
canvas display-browser --screen kitchen -- open https://USER_REQUESTED_SITE
canvas display-browser --screen kitchen -- snapshot -i
canvas display-browser --screen kitchen -- click @e3
canvas display-browser --screen kitchen --action canvas
```

On Linux x86-64, native display setup downloads and caches Chrome for Testing
on the rendering computer by default. It doesn't use a regular Chrome
installation just because it is present: that browser may ignore the unpacked
capture extension. For offline or managed hosts, point `NOVA_HOST_CHROME` at
an installed, compatible Chrome for Testing executable before connecting.
A valid browser path does not prove capture: check `canvas display-status
--screen kitchen` and confirm the receiver is displaying frames. The browser
used for a connection is saved with that screen.

Repeat connect with a different --screen and QR for each display. Every named
screen has independent private credentials, Chrome, stream, revisions and drafts.
Pass its name on every command; omission selects the unnamed default installation.
NOVA_LOCAL_STATE_DIR optionally changes the parent directory for all profiles.
Browser control uses pinned upstream agent-browser 0.39.2, automatically installed
from its official release with a pinned SHA-256. No Node/npm is required.
`canvas display-browser --screen NAME -- UPSTREAM_ARGS` executes the real binary
with native stdin/stdout, exit status, current working directory and all upstream
commands/options; no Canvas command allowlist or cloud per-action proxy. Use `--json`
for parsed output, `eval --stdin` for code, and normal paths for screenshots,
full-page captures, PDF, uploads and downloads. Features remain subject to upstream
CDP and platform capabilities. Canvas supplies a private per-screen connection.

`canvas display-browser-access --screen NAME` returns private `launcherPath`
(Unix) and `configPath`: use the launcher directly, or load the binary/environment
from the private JSON to run upstream yourself. Never share these files: they
contain a connection capability and expire when the source retires. Canvas's CLI
clears inherited agent-browser configuration and sets private artifact permissions.
The stream remains attached to its original display tab; extra research tabs are
available but do not automatically replace that stream. `--action canvas` returns
to the captured tab and reconciles the Canvas binding. Stop/disconnect retires
its endpoint; obtain new access after a source restart. Other screens have their
own private Chrome. Native browser control has no Canvas DOM/URL policy; generated
pages retain the hosted sandbox. The [agent skill](https://canvas.ardabot.ai/display/agent)
documents browser control, canvas authoring, 1080p household UI and automatic feeds.

Canvas is the public product and CLI name. The legacy `nova-cast` binary, protocol
headers, state directories and environment variables remain compatible so existing
pairings and integrations continue working. New source builds also produce `canvas`.

## Named component library

See [the agent workflow](../../docs/named-components.md) for durable host-side CRUD and selection by name. These tools also appear in stdio MCP and `display-tools`; headed-browser hosted MCP retains its existing canvas-local ID tools.
