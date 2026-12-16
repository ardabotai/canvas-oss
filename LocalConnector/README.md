# Canvas Cast local connector (developer beta)

## Public CLI download

Preferred: a compiled `nova-cast` binary with the same stdin JSON / stdout JSON contract. Product install is that Rust binary plus Chrome. Do not install Node or npm. Build from this checkout with `cargo test --manifest-path LocalConnector/cli/Cargo.toml` and `cargo build --release --manifest-path LocalConnector/cli/Cargo.toml` (see [cli/README.md](cli/README.md)). GitHub Actions uploads per-OS archives; copying them onto https://downloads.ardabot.ai/ (via `Distribution/script/package-native-cli.py` then wrangler) is still a manual publish step. Fetch `latest.json` and use `native.binaries` when present: `aarch64-apple-darwin` (macOS Apple Silicon), `x86_64-apple-darwin` (macOS Intel), `x86_64-unknown-linux-gnu` (Linux x86_64), `x86_64-pc-windows-msvc` (Windows x86_64). Archives are named `nova-cast-VERSION-TARGET.tar.gz`. Native `nova-cast` 0.4.0+ is JSON CLI, stdio MCP, Chrome capture and the sink. Windows mDNS browse may need a firewall allow; pin a receiver address if discover is empty. Verify the installed version; download publication is separate from this source change. Read release limitations before launching: this developer beta requires a compatible automatic-launch server and a supported Google Cast display on the same network. Canvas TV receiver C7FCF205 is published; device serial registration is not required. Never claim a download proves the complete launch flow is production-ready.



## Connection paths

Canvas supports two equally valid flows. This connector is for LAN launch on a home computer; headed pairing does not require it.

- **A) Headed browser** — the user already has Canvas open (tab, phone, or Cast CAF appliance QR). Pair via `claim_canvas` / hosted MCP or OAuth `get_canvas`, then preview→publish. No Mac host helper or sink.
- **B) Headless Cast Streaming** — native `nova-cast` 0.4.0+ JSON CLI/stdio MCP on macOS, Linux, or Windows: `discover` → `probe` (idle only) → abort if busy → `host_start` with `presentationURL` `https://canvas.ardabot.ai/appliance` → `sink_start` → canvas tools with `binding.screenID` (`stream-…`). Native `host_start` launches Chrome and returns the bound stream- screen ID. Install is `nova-cast` plus Chrome (auto-detected or `NOVA_HOST_CHROME`). See [host](host/README.md) and [cast-sink](cast-sink/README.md).
- **Legacy CAF** — `connect_screen` launches published receiver **C7FCF205** on a discovered Cast UUID. Alternate local path, not Streaming.

## Mac host rendering

The `host_start` / `host_status` / `host_stop` / `host_stream` commands own a Chrome tab on macOS, Linux, or Windows and emit live A/V. See [host setup and limits](host/README.md). The producer exposes a private local VP8/Opus WebM stream. The experimental [native Cast Streaming sink](cast-sink/README.md) admits that stream and provides a Mac-local host → sink e2e harness, with a separate one-attempt live mode for your own explicitly selected Cast device. Always discover and probe first; busy non-idle receivers are refused without takeover or retry. See the [agent and third-party device flow](cast-sink/README.md#agent-instructions-third-party-devices-discover--probe--host--sink) for selectors and cleanup. Physical receiver playback remains separately qualified. Legacy CAF `connect_screen` remains available as an alternate local path; it renders on the receiver and is not Cast Streaming.

## Headless Cast with hosted Canvas

Path B uses local discovery plus host_start/sink_start against the existing hosted Canvas service (`https://canvas.ardabot.ai/appliance`). Do not set up a local canvas server or claim offline operation. After the user selects an idle screen and authorizes launch, native `host_start` privately binds the appliance canvas via `bindHost` and returns `binding.screenID`. Continue with canvas commands through this local MCP/CLI using the `stream-…` screenID. Legacy CAF `connect_screen` is the alternate receiver-rendered path (C7FCF205). The cloud-hosted /mcp endpoint is the headed path; it cannot launch a local TV.

The user grants local-computer access and selects the target screen. That launch request is sufficient: no separate hosted connector approval, OAuth login, QR scan or code. Reuse an already selected target and launch authorization. Keep hosted Canvas reachable during use. Verify actual browser receipts before reporting a successful build. If the user already has Canvas open, use headed claim_canvas instead of this LAN flow.



Agent onboarding: read [SKILL.md](SKILL.md) for both headed pairing and LAN Streaming/legacy CAF, then build → preview → publish → control. The same guidance is generated into Canvas’s `/agent` and `/SKILL.md` and the web/device skills. Local tools use screenID instead of controlToken; the connector handles pairing privately.

Run on the user's macOS, Linux, or Windows computer on the same LAN as the TV. Native discovery, CAF, stdio MCP, schemas, Chrome capture and the sink need no Node or npm. Chrome is auto-detected or set with `NOVA_HOST_CHROME`. Windows mDNS browse may need a firewall allow; pin a receiver address if discover is empty. Cloud-hosted MCP cannot discover the user's LAN.

## Establish access to the home network first

Canvas Cast should help the user get a working local connection, not stop at saying that a cloud agent cannot discover devices. Before discovery, determine where your command tools actually run. A desktop chat app may still execute commands in a cloud computer. Ask which Mac or Linux computer is on the same home network as the target screen when this is unclear; do not probe unrelated networks.

If you already have user-authorized command execution on that computer, install the native Canvas CLI (`cargo build --release --manifest-path LocalConnector/cli/Cargo.toml`, or the published `nova-cast` binary from downloads.ardabot.ai when `latest.json` lists `native.binaries`) and set `NOVA_HOST_CHROME`. Bound Streaming canvas does not need Node, npm or a separate sink binary. Verify discovery, then run discover. Reuse an existing installation. Do not invent a published npm package, silently replace another checkout, or treat skill installation as proof that the CLI is installed. Report missing prerequisites and help install them using the computer's normal supported package manager.

If your tools run remotely, walk the user through one supported route: use a local coding agent with terminal access on their home computer; connect that computer through your client's documented local-computer/companion feature; or use an already authorized SSH connection to that computer. Ask which client and computer they use, then give concrete instructions for that supported combination. The user completes sign-in and access grants themselves. Never ask for passwords or private keys in chat, expose a shell/MCP port to the public internet, disable firewalls, or promise that adding the hosted MCP gives LAN access. A VPN alone may not carry Cast multicast: run discovery on the home computer itself.

After access is established, run the CLI there and verify discovery returns actual devices. If you cannot execute commands on that computer, give the user the CLI commands to run locally and explain that ongoing agent-driven control still needs the local execution connection; do not claim the setup is complete from pasted discovery output. Keep the computer awake and connected while launching or issuing local commands. If the user declines local setup, offer the existing browser QR/link path as an explicit alternative.

Local access enables discovery of supported Cast displays, not arbitrary control of every device on Wi-Fi. Keep device capabilities, receiver registration requirements and user-selected playback takeover checks intact.

From the Canvas checkout:

```sh
# Native 0.4.0+ JSON CLI and stdio MCP (same 45 tools). Chrome is the only extra.
NOVA_CLI=/absolute/path/to/nova-cast
export NOVA_HOST_CHROME='/absolute/path/to/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
"$NOVA_CLI" mcp
# Configure MCP with command /absolute/path/to/nova-cast, args ["mcp"].
# For one-shot CLI use a separate process after MCP releases the state lock:
# "$NOVA_CLI" TOOL < private-request.json
# Streaming order: discover, select, probe idle, host_start, sink_start.
# Product presentationURL: https://canvas.ardabot.ai/appliance
# Use host_start.binding.screenID for subsequent canvas tools.
# Legacy CAF: connect_screen with the selected UUID and confirmed:true.
```

MCP configuration: command `/absolute/path/to/nova-cast`, args `["mcp"]` (native version 0.4.0+). It exposes all 45 MCP tools and schemas, including templates/render, draft/preview/publish, host observation/input, binding, Chrome capture and the sink. One connector process per state directory; close it before using standalone JSON CLI against the same directory. Canvas mutations retain operation IDs, revisions and browser acknowledgements. Private preview URLs are returned as tool data for inspection, never diagnostic logs or chat. MCP watches only sessions used by that process and rebinds the same screen ID after host recovery; wanted sinks restart only after confirmed owned teardown and the native idle recheck. JSON CLI reconciles on later status/canvas calls. Sink terminal cleanup persists through a detached Rust supervisor.

The CLI reads JSON from stdin and writes JSON to stdout. `NOVA_ORIGIN` selects the HTTPS deployment; `NOVA_LOCAL_STATE_DIR` selects private storage (default `~/.nova-local`). The native binary talks CAST-v2 itself. Credentials and claim recovery keys are saved with directory mode 0700 and file mode 0600 on Unix, never sent back through tool results. This is filesystem protection, not a hardware credential vault. Do not copy this directory into agent conversation memory.

Discovery takes five seconds, shows Cast screen advertisements only, and never launches them. Audio groups/speakers are excluded. Current transport supports private IPv4 LANs; multicast-disabled/guest/VPN networks may prevent discovery. Advertisements are untrusted and Cast transport is not a cryptographically verified device-ownership proof. Never infer authorization from a friendly name. The first launch needs explicit user selection. Discover screenIDs are 8-4-4-4-12 hex; Chromecast firmware often uses UUID version nibbles such as 9 or f — pass the advertised ID exactly. Canvas TV receiver C7FCF205 is published; device serial registration is not required. If launch clears Backdrop then returns `app_id=None`, the receiver did not stay running on that device (Default Media Receiver working is not Canvas compatibility); inspect the TV and `reset_launch` before retrying.

Local launch automatically requests `/control/local/launch-ticket`: a rate-limited, single-use, two-minute ticket admitting a fresh anonymous canvas only. It does not grant control of an existing screen or prove LAN ownership. The receiver returns its pairing capability over Cast and the connector privately claims it. An explicit screen selection remains required. The server must include this endpoint; older deployments must be updated, not worked around with approval links. Legacy `login`/`finish_login`/`logout` remain for compatibility; `logout` only revokes legacy grants. Use `disconnect_canvas` to revoke a saved canvas. Hosted MCP OAuth is a separate path for remote clients; its consent is completed by the user.

An interrupted launch is recorded as unknown and blocks automatic relaunch. Inspect the TV and ask the user before `reset_launch` with confirmed:true, rediscovery, and another launch. A lost claim response uses the saved pairing link and claim key to recover. An offline saved canvas does not cause automatic replacement. A successful connection means get_canvas actually returned; a Cast launch alone is not rendering evidence.

This release discovers and launches Chromecast/Google Cast displays. It does not advertise Canvas Linux appliances on mDNS or implement direct-LAN appliance control; existing appliance QR enrollment and device relay remain the path for those devices. Cast receiver workspace persistence across teardown is not guaranteed.

Validation: `cargo test --manifest-path LocalConnector/cli/Cargo.toml`, `cargo test --manifest-path LocalConnector/cast-sink/Cargo.toml`, Web unit/Elixir tests, and `Web/e2e/local-connector.spec.ts`. A leftover host→sink harness remains under `LocalConnector/cast-sink/tests/` for developers; it is not an install or agent path. Transport fixtures do not qualify hardware discovery, TV rendering, or firmware behavior. Physical testing requires a Cast display on the LAN and user-approved playback takeover. Chromecast Ultra CAF checks remain a separate hardware gate (`connect_screen` / C7FCF205). Streaming path documentation does not claim Ultra playback qualification.

## Multiple screens

Use `name_screen` to save a distinct user-confirmed label for each paired UUID. `list_screens` lists saved grants, not live availability. Every canvas tool requires `screenID`; obtain revision/dimensions and review/publish drafts independently per target. One connector controls multiple ongoing canvases with sequential requests. Different screens can show different components/data; there is no automatic mirroring, synchronized playback or atomic multi-screen update. A failure on one screen must not redirect its content to another.

## Managed observation feeds

For recurring weather/calendar JSON observations, use the optional Linux
[managed feed runner](feeds/README.md). It fetches and selects data on the rendering
host, keeps credentials out of authored pages, and delivers through the existing
`set_component_data` contract. It adds private cache recovery, bounded retries,
stale/unknown freshness, cancellation, and status for Canvas doctor. It never
publishes source or starts a live renderer automatically.
