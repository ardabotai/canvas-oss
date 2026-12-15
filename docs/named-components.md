# Saved named components (local increment)

The authoritative library is in the rendering computer's existing private connector `state.json`, under `componentLibraries`, not in the display browser. It uses the existing process lock and durable atomic replacement (0700 directory / 0600 file). Namespace = control origin + selected screen identity; a cloud `--screen` profile adds filesystem isolation. No shared/public catalog or new service is introduced. Authored source and state are private; do not place credentials in them. Use managed data paths for credentials.

The native JSON CLI and stdio MCP expose:

| Tool | Effect |
| --- | --- |
| `create_saved_component` | Save a new unique `name`, `title`, `format`, `source`, optional `state`/`data`; no display changes |
| `list_saved_components` | Names, IDs, labels, formats and library revision; no source |
| `read_saved_component` | Source/state/data and revision for exact name |
| `update_saved_component` | Change supplied fields; optional `newName`; retain stable library ID and omitted fields |
| `delete_saved_component` | Remove library record; keep the currently published screen unchanged |
| `show_component` | Resolve name on host and prepare a private draft for explicit review/publication |

Names must match `[a-z][a-z0-9_-]{0,63}` exactly; missing, uppercase, whitespace and duplicate names are rejected. Titles may duplicate. No inferred names or legacy-title migration. Existing `create_component`, `update_component`, `navigate`, and ID-based callers retain their semantics. Legacy `delete_component` still deletes a live view and selects its neighbor when needed; library delete does not invoke it.

CRUD mutations require `operationID` and `expectedRevision` from library list/read (new namespace starts at 0). Updates/renames/deletes increment that namespace's revision. Exact operation retries return the original receipt; reuse with different arguments fails. The last 128 receipts are retained; older retries still cannot pass their stale revision. Concurrent writers fail busy instead of overwriting each other. Limits: 256 entries per namespace, 32 MiB total connector state for library writes. Corrupt/incompatible library metadata fails closed; it is never silently reset. Source isn't executed when saved.

## Cloud-paired streaming display

Run on the authorized rendering host. `display-control --screen NAME` selects the already-paired profile; omit `screenID` from its tool arguments:

```json
{"name":"create_saved_component","args":{"name":"boston-weather","title":"Boston weather","format":"html","source":"<h1>Boston weather</h1>","operationID":"save-weather-1","expectedRevision":0}}
```

Pass that JSON on stdin to `canvas display-control --screen NAME`. It saves even when the receiver/relay is offline, provided the local profile is paired. List/read are similarly local. `display-tools` exposes the schemas.

Before showing, read `get_canvas` and use its **canvas revision** (distinct from the library revision):

```json
{"name":"show_component","args":{"name":"boston-weather","operationID":"preview-weather-1","expectedRevision":7}}
```

This returns the ordinary `prepare_draft` response. Keep preview URLs private. Inspect using `display-preview` or `screenshot_draft`, then call `publish_draft` with a fresh operation ID, current canvas revision, exact draft ID/version and `review:"visual"` only after actually inspecting that screenshot (otherwise honestly structural). Wait for its paint receipt. Saving is not approval; changed source never bypasses this gate. The existing native host captures the published canvas and sends audio/video through unchanged WebRTC/HTTPS paths. The physical display receives media, never library source.

An optional live `componentID` makes showing an update; absent that ID publication creates a new live view. The library ID is **not** a live component ID. Showing is deliberately two-phase and does not automatically navigate to a previous publication. Library rename/delete leaves live components and their running state untouched; show supplies the saved state/data as authored initial values.

## Local Cast CLI / stdio MCP

Use the same six tool names with `screenID` (the existing authorized streaming screen). CRUD can run offline; `show_component` requires an existing streaming `hostBinding`. Legacy receiver-only bindings are refused rather than executing source on the display. Establish a streaming session through the existing authorized workflow first. The hosted headed-browser HTTP MCP has no access to a computer's private filesystem; it retains its existing ID tools. Use the native MCP/CLI on the rendering computer for this feature.

Tests use disposable state, local servers and software receivers. No real library records, device pairing, live dashboard or production settings are altered.

## Reproduce isolated verification

Run Rust coverage with `cargo test --locked --manifest-path LocalConnector/cli/Cargo.toml --lib --tests`, then build `cargo build --locked --manifest-path LocalConnector/cli/Cargo.toml --bin canvas`.

With normal development dependencies installed, build renderer assets and run a **separate** Web instance using its documented development setup, a free loopback port, and disposable `NOVA_STATE_DIR`. Do not point this harness at production. Example (from Web): `PORT=3418 NOVA_CONNECTION_PORT=3419 NOVA_STATE_DIR=/tmp/canvas-library-fixture node script/run.mjs --dev`. Warm the development `/appliance` and `/preview` routes first, or use a built local Web instance to avoid development compilation/reload timing.

From the repository root:

```sh
NOVA_HOST_CHROME=/usr/bin/chromium node LocalConnector/host/tests/named-components-e2e.mjs --origin http://127.0.0.1:3418 --out /tmp/canvas-library-result.json
```

The harness creates its own relay, native session, pairing and library in a temporary directory; it stops these and removes the directory in `finally`. Stop the separate Web fixture after testing. It checks save before renderer startup, name resolution into a private draft, required review, live paint, edited-source privacy, metadata rename, delete-without-live-removal and actual decoded authored pixels through HTTP media. It uses a private browser preview for loopback because the existing native `display-preview` capture command pins its production preview origin. No preview-origin guard is relaxed. This does not qualify Android, WAN/WebRTC, or production rollout for the new increment.
