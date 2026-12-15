# Canvas: send your agent a screen

A blank browser canvas controlled by the agent you already use. Open Canvas, send the displayed QR/link to your agent, and ask for personal software. No Canvas inference, login, or account key. React TSX uses the shared native renderer; full HTML, scripts and HTTPS assets run in an opaque-origin sandbox.

## Run locally

For a containerized development environment with mounted source and Next.js live
reload, run `./script/dev.sh` from the repository root. See
[local development](../docs/local-development.md) for commands and port settings.

Node 22+, pnpm 10, and either Elixir 1.18+/OTP 27+ or Docker:

```sh
pnpm --dir Canvas install --frozen-lockfile
pnpm --dir Web install --frozen-lockfile
pnpm --dir Web dev
```

The launcher starts the Elixir connection service on port 3001 and Next.js on port 3000. If Elixir is not installed, it builds and uses the pinned development Docker image automatically. Set `NOVA_ELIXIR_RUNTIME=docker` to choose Docker explicitly.

Open http://127.0.0.1:3000. The QR points to `/agent#CODE`. The agent reads the code from the original fragment privately. Both `/agent` and `/agent/quickstart` serve a short plain-text guide. The full installable guide at `/SKILL.md` includes the same introduction. `/agent.json` supplies machine-readable schemas and links to both guides.

Run `node Web/script/build-skill.mjs` from the repository root to regenerate the skills from `control/instructions.mjs` and `control/commands.mjs`. The Web template uses an origin placeholder. The live routes use their configured origin and the downloadable skills use https://canvas.ardabot.ai.

## Two connection flows

Agents should treat these as equal, not as a default plus fallback:

- **Headed browser** — Canvas is already open (tab, phone, or Cast CAF appliance QR). Pair with `claim_canvas` or OAuth `get_canvas`. No Mac host/sink.
- **Headless Cast Streaming** — native nova-cast 0.4.0+ JSON CLI/stdio MCP on macOS, Linux, or Windows: local `discover` → `probe` → abort if busy → `host_start` (`presentationURL` must be `https://nova.ardabot.ai/appliance`) → `sink_start` → canvas tools with `binding.screenID` (`stream-…`). Native `host_start` binds the canvas. Chrome is auto-detected or set with `NOVA_HOST_CHROME`. Windows mDNS browse may need a firewall allow; pin a receiver address if discover is empty.
- **Legacy CAF** — `connect_screen` launches receiver C7FCF205. Alternate local path, clearly labeled, not Streaming.

For a local production build: `pnpm --dir Web build`, then `pnpm --dir Web start`. Set environment variables on the process: the launcher reads configuration before Next loads any .env files. Do not use `next start`. `server.mjs` hosts Next.js, HTTP controls, and the official TypeScript SDK MCP adapter. It forwards commands to Elixir over a service-authenticated private HTTP API; it does not own browser sockets or session state.

## Install as an app

Open Canvas controls (`···`) → **Install Canvas**. Chrome/Edge use their native install prompt when available; other browsers receive brief instructions for their install menu, Safari Add to Dock, or iPhone/iPad Add to Home Screen. Installed windows open without browser tabs and retain the fullscreen button and `F` shortcut on supported devices. Installation is optional and never interrupts pairing.

The manifest uses the existing Canvas icons and monochrome standalone window. HTTPS is required outside localhost. The service worker caches only `/offline.html`: offline launches show a retry screen, while pairing, credentials, agent routes, generated components and control requests remain network-only. No background command replay or forced update reloads. Saved canvases retain the existing per-window storage behavior; installation does not add account sync or transfer another browser's canvas. Export/import remains available for moving tools.

`pnpm --dir Web e2e e2e/pwa.spec.ts` verifies Chrome installability, install-event handling, mobile guidance, offline recovery and cache boundaries. Native OS installation dialogs and launching from a real home screen/Dock still require manual qualification.

## Connection architecture

Background authoring uses `queue_component` (create/update only), `get_operation`, and `cancel_operation` over both HTTP and MCP. Unstarted jobs expire after one hour by default, adjustable from one minute to 24 hours. A canvas may retain at most 10 queued/applying payloads totaling 1MB; the existing session and receipt limits also bound total storage. Payloads live in the encrypted connection store only until dispatch/completion, failure, cancellation or expiry. Small deduplication receipts remain bounded by the existing operation limits; disconnect removes everything. Expiry is checked on access, timer, dispatch and restart.

The client reports foreground availability. Queued work waits for visibility and validates the exact expected revision before replacing saved content. `queued` means stored, `applying` means dispatched, and `rendered` requires the browser's paint/commit acknowledgement. Interrupted execution becomes `unknown_outcome`, never an automatic retry. Only explicit pre-execution refusal can return work to the queue. Live scripts cannot be queued and require a visible browser. Installing the PWA does not guarantee background execution or keep a suspended socket alive.

`ConnectionService/` is an Elixir/OTP application using Bandit and WebSock, preserving the JSON WebSocket protocol. A supervised GenServer per canvas owns atomic claims, operation admission, deduplication and browser acknowledgements. Claimed sessions and mutation receipts are synchronously journaled in an encrypted DETS store before acknowledgement. Session, index and service restarts restore those records; an interrupted command stays `unknown_outcome`, never an automatic retry.

Node retains the authoritative Zod command definitions, generated instructions and official MCP SDK. Its private Elixir API uses a separate service secret. Browser credentials never enter generated content. The browser owns saved tools and resumes its claimed session after socket interruption or reload. Keep one service replica and its persistent volume.

## Containers / hosting

From repository root:

```sh
export NOVA_CONTROL_SECRET="$(openssl rand -hex 32)"
# Local packaged validation; set this to your public HTTPS origin for hosting.
export NOVA_PUBLIC_ORIGIN=http://127.0.0.1:3000
docker compose -f Web/compose.yaml up --build -d
```

The Compose package runs Next.js, an Elixir OTP release, and Caddy. Only Caddy's port is published (`NOVA_LISTEN`, default `127.0.0.1:3000`). It routes `/control/socket` directly to Elixir, blocks `/internal/*`, and sends UI/HTTP/MCP to Node. Access logging is disabled. Caddy replaces the trusted client-IP header used by Node's rate limit; only enable `NOVA_TRUST_PROXY=1` when Node is exclusively behind that trusted proxy. Never publish the internal Node or Elixir ports.

For hosting, set `NOVA_PUBLIC_ORIGIN=https://your-host`, a stable random `NOVA_CONTROL_SECRET`, and put the published Caddy port behind HTTPS termination that supports WebSocket upgrade and at least 35-second request timeouts. Configure `NOVA_LISTEN` for that private host interface. Caddy's included configuration is an internal HTTP router, not public TLS provisioning. Use one replica initially: multi-node session routing is not implemented. Cloudflare can terminate HTTPS in front of this package; BEAM itself needs container/VM hosting.

For separate deployments, Node requires `NOVA_CONTROL_URL` (private Elixir base URL), the matching secret and public origin. `NOVA_SOCKET_ORIGIN` defaults to the public origin; use it only when sockets have a separate public endpoint. Set the public origin exactly, without a path or trailing slash. WebSocket Origin must match. Set `NOVA_MAX_ROOMS` and `NOVA_MAX_OPERATIONS` on Elixir to adjust bounded capacity; defaults remain 128 and 2,000 pending/completed mutation records. `/healthz` checks the adapter's authenticated connection to Elixir. Private metrics contain aggregate counts and BEAM memory, never tokens or component content.

No external database is required. `NOVA_STATE_DIR` contains the embedded encrypted pairing store; Compose mounts a named `nova-state` volume. Preserve that volume and the stable `NOVA_CONTROL_SECRET` together across releases. A wrong encryption key fails startup closed. The local port-3000 launcher creates a private `.nova-state` directory and stable service key automatically. Remote agents cannot reach a loopback link: public HTTPS hosting is required for external use. This service remains independent of the encrypted phone relay. Neither supervision nor reconnection replays commands automatically.

## Contract

- Unclaimed QR secrets last ten minutes and rotate automatically. The first successful claim establishes a durable grant with no scheduled expiry. Socket loss, browser reload and service restart preserve it; owner Disconnect or the agent's `disconnect_canvas` permanently revokes it. Agents must save a random 32-byte base64url `claimKey` before claiming, then save the returned `controlToken`. Repeating the same code and claimKey recovers a lost response; another key cannot take over. Legacy claims without claimKey cannot recover a lost response.
- Browser owner and agent credentials are separate. Tokens never enter generated frames or exported workspaces. Owner requests require same-origin browser access; agent HTTP uses Bearer tokens and MCP tools receive the scoped token explicitly. MCP session IDs are not authorization. An unavailable screen reports `offline`; clients retain their key and wait for the browser to resume. An interrupted mutation reports `unknown_outcome` and is never replayed automatically.
- Pairing diagnostics distinguish malformed input (400), an unknown code (404), confirmed expiry (410), and an existing claim (409). Unknown means no retained evidence, not proof of expiry. Diagnostic tombstones expire after 24 hours and are capped at 4,096 entries; startup, periodic and write-time cleanup removes them from memory and disk. These limits never evict live sessions or command receipts. If claim recovery is unavailable, select Disconnect, then Reconnect to authorize a new agent; Reconnect alone preserves the existing grant.
- The browser owns persistence, source validation, revisions and receipts. New components insert right of focus; edits replace in place. Candidate source is saved only after paint; import validates every component before replacing the workspace. Compilation/render failure retains the previous source. Local browser state is saved before acknowledgement. Offscreen data writes report `saved`, not `paint`.
- Workspace mutations and queued source submissions require a unique operation ID and expected workspace revision. get_operation/cancel_operation use the target operation ID; disconnect_canvas revokes the grant without a revision. A grant retains up to 1,000 operation records without eviction, including uncertain outcomes. Duplicate identical requests return the stored result; differing arguments conflict. One browser operation runs at a time. The service bounds requests (350KB), rooms (128), per-IP request rate, 2,000 total operation records and grants. An unacknowledged operation blocks mutations until the browser resumes and replaces its execution frame. Receipt capacity remains bounded: a full history reports capacity instead of evicting duplicate protection; explicitly disconnect and re-pair to begin a new history. No blind replay on disconnect/restart/timeouts.
- Execute scripts only in the focused component. JSON results are bounded to 32KB, deadline five seconds. Timeout does not cancel code or undo effects. Reload the frame before executing another script after timeout. Source updates are durable; direct DOM/style changes are temporary. Arbitrary code can still hang a browser process; iframe sandboxing is not hard CPU isolation.
- React and HTML both expose `window.nova.getState()`, `setState(object)`, `getData()`, `reportError(message)`, and `nova:data` / `nova:state` window events. React also receives state/data/actions props. Data includes a one-second browser clock plus agent-supplied values. Preserve actual provider timestamps in supplied data. State/data are bounded JSON objects, 32KB each, max 32 components.
- `get_canvas` measures `display.container`, `viewport`, and `screen` in CSS pixels on every read, including before the first component exists. It returns `devicePixelRatio` and a suggested full-container canvas backing-store size; physical DPI is unknown (`null`). Container dimensions fill the available viewport, including before generation. The bottom controls auto-hide over rendered components and reveal at the bottom edge (or by touch/keyboard); they overlay rather than resize the canvas. Resizing/fullscreen does not change the workspace revision. Agent instructions favor large, high-contrast content readable at a distance on TVs and mounted monitors, while keeping components responsive.
- Web components use a fixed screen with no page or nested-panel scrolling. The sandbox clips overflow; agents must fit essential content, simplify, or paginate with large controls rather than rely on clipping or tiny text. This web presentation policy does not change native renderers.
- Sandbox CSP permits HTTPS assets/fetch/SSE and WSS, with browser CORS and gesture/media policies. Opaque frames send Origin `null`. No proxy, native privileges, parent storage access, credential vault or provider secrets in artifacts. Keep sensitive account connections with the agent and push useful observations. Outer controls always remain outside the sandbox.
- Per-tab browser workspaces and claimed access survive reload. Web Locks prevent duplicated tabs from inheriting an active tab’s credentials; separate tabs pair independently. Clearing browser session storage loses its owner credential and requires fresh pairing. Export before closing a tab or clearing storage if you need a portable backup. Exports contain components/state/data only. Import accepts the previous browser prototype's v1 files; previous account/local storage keys remain untouched.

## Checks

```sh
pnpm --dir Web test:connections
pnpm --dir Web test
pnpm --dir Web typecheck
pnpm --dir Web build
pnpm --dir Web e2e
```

Playwright starts the real custom production service on port 3100. Set NOVA_EXTERNAL_SERVER=1 and NOVA_TEST_ORIGIN to run the same suite against a running container. It decodes the initial screen screenshot, reads instructions, claims access, and exercises real HTTP/MCP/WebSocket/browser rendering. ExUnit tests exercise real session processes, expiry, concurrent claims, crashes, uncertainty and isolation. The TypeScript integration suite starts the real Elixir service and exercises HTTP/WebSocket credentials, receipts, budgets and interrupted adapter responses. No AI inference or authenticated provider mocks are required by this architecture. See `../reports/local/nova-web-v1/qualification.md` for current local execution evidence and agent/hosting boundaries when present.

To exercise transport capacity independently:

```sh
cd Web
NOVA_LOAD_CONNECTIONS=512 node script/load-connections.mjs
```

This starts an isolated Elixir service, opens real WebSockets, issues concurrent duplicate HTTP commands, checks single execution and complete cleanup, and records aggregate BEAM memory and latency in `reports/local/nova-elixir/load.json`. Acknowledgements are synthetic; this is not browser-rendering performance or proof of a speedup over Node. The Playwright suite separately verifies actual rendering. See `docs/elixir-connections.md` for the migration's local qualification evidence.

Native apps, Arda device/account sync, cross-device routing, public sharing and account libraries remain outside this MVP. The older any-device network design is retained separately in `docs/account-device-network.md`.

For the optional real Claude Code acceptance test, authenticate the CLI first and run `node Web/script/qualify-claude.mjs` from the repository root while Canvas is running locally. It supplies only a screenshot and the requested task to the agent, and uses a disposable browser canvas.

## Private draft review

Agents use `prepare_draft`, open the returned private `previewURL`, inspect screenshots and interactions, and call `publish_draft` for the exact reviewed version. Edits use `update_draft` and require another review. Drafts expire after 15 minutes or reload; their state is separate from published tools. All five draft commands are available through HTTP and MCP, with generated agent instructions and skill documentation. See [private preview contracts and validation](docs/private-previews.md).

## Agent work indicator

Agents call `set_agent_status` with `status: "working"` before authoring.
In the draft flow, `publish_draft` validates, commits and fades the loader;
`status: "finished"` never publishes a private draft. Legacy immediate
component commands can use `finished` after paint and verification. Both
HTTP and MCP expose the tool with the usual scoped credential, operation ID,
and expected revision. Status is ephemeral: it does not modify saved tools or
advance the workspace revision. The `status` receipt acknowledges the indicator,
not a component commit.

The pixel cube and “Your agent is building the UI now” show generic activity.
After staging, a first draft keeps a review loader until publication, discard or
draft expiry; existing tools remain visible while their draft is reviewed.
Generic activity uses a 200 ms fade (no transition with reduced motion).
Failed component validation, disconnect/reload, and a two-minute lease clear the
indicator. Long work can refresh the lease with a new operation ID. Repeated
operation IDs return their prior receipt without restarting the indicator.

Qualification for durable pairing is recorded in `docs/elixir-connections.md`. Browser coverage includes
HTTP/MCP status, keeping the overlay through paint, finishing, failed-edit
recovery, stale/duplicate requests, expiry, disconnect, and reload.

## Video and streaming services

Assume a TV with no mouse or keyboard. Component workflows stay inside Canvas and use the paired agent for navigation and input; keyboard/pointer controls are optional conveniences. YouTube and Vimeo embed players work inside HTML/React components using `nova-video`. Subscription services are excluded for now: no catalog, placeholders, external tabs or app launchers. Playback requiring local user activation is not hands-free qualified. See [media authoring, isolation and verification](docs/media.md).

## Google Cast (desktop Chrome)

The optional Cast sender and `/cast` receiver let agents control a TV canvas directly. Set a registered `NOVA_CAST_APP_ID` to enable discovery; the homepage changes its first instruction only when desktop Chrome's SDK reports an available destination. Other browsers keep the existing instructions. See [Cast setup and qualification](docs/cast.md) for registration, security, storage limitations and real-device acceptance. Automated SDK fixtures are not physical Chromecast qualification.

### Hosted MCP origins and authentication

`/mcp` supports anonymous Streamable HTTP discovery; canvas operations still
require pairing and their explicit control token. It does not advertise OAuth
through `WWW-Authenticate`. A 404 at the root OAuth well-known metadata URLs is
therefore not an anonymous MCP connection failure. Optional OAuth is enabled with
`NOVA_OAUTH_ENABLED=1` and uses the separate `/mcp/oauth` resource and its
`/.well-known/oauth-protected-resource/mcp/oauth` discovery URL; unauthenticated
requests to that resource receive a Bearer challenge.

MCP accepts the deployment origin, `https://chatgpt.com`, and
`https://chat.openai.com`. Add exact HTTP(S) origins with the comma-separated
`NOVA_MCP_ALLOWED_ORIGINS` environment variable (no paths, wildcards or `null`).
Only `/mcp` and the enabled `/mcp/oauth` receive this policy and CORS responses,
including 204 preflights. Requests without Origin remain supported for native
clients. Unknown origins are rejected; `/control/*` and the connection service's
`/control/socket` retain their existing same-origin checks. Adding a client origin
does not grant canvas authority or change pairing/token validation.
