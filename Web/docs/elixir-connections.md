# Elixir connection service qualification

## Durable pairing update

Claimed grants now have no scheduled expiry. Owner Disconnect or agent
`disconnect_canvas` revokes them; reloads, transport loss and service restarts do
not. Save the agent-generated claimKey before claiming and save the returned
controlToken before issuing commands. Retrying the same claimKey/code recovers a
lost claim response without allowing another agent to take over.

Encrypted DETS records retain credential hashes and bounded mutation receipts.
Writes sync before successful responses. A pending operation is journaled as
unknown before delivery, so a crash never restores it as safe to replay. The
service key and named state volume must survive deployment together. Committed workspace
source/state remain in browser storage; expiring queued source is now also held
in the encrypted server store until dispatch or removal. See Web/README.md for
the current queue contract.

Validation at the durable-pairing release (before the queue/PWA update): 17 ExUnit and 26 service/unit tests passed, including
real service stop/start, claim recovery, completed and interrupted receipt
recovery, encrypted storage, offline revocation and revocation surviving restart.
All 30 desktop Chromium/mobile WebKit cases passed against both the local
launcher and packaged Caddy/Node/Elixir release. Coverage includes duplicate-tab
isolation, automatic socket resume, reload with the same key, pending owner
revocation retry, lost claim recovery, HTTP/MCP, and rendering/scripts.

The real container restart test passed: offline retained access, same-key claim
recovery, owner resume, interrupted-operation deduplication without execution,
and explicit agent revocation surviving a second restart. The first container
run caught a test racing the asynchronous owner DELETE; the assertion now waits
for the successful revocation response before checking rejected access. The
second run reused the same built application images and passed. Logs:
`reports/local/nova-elixir/durable-container.log` and `durable-browser.log`.

Public HTTPS/WSS validation passed on `nova.ardabot.ai` using the real in-app
browser with normal Turnstile admission: discarded claim response recovery,
building/finished indicator, HTML and React paint receipts, script results, saved
state, in-place edit and failed-edit recovery, MCP read, reload with the SAME key,
and agent disconnect rejecting both the grant and its recovery material.
Evidence: `reports/local/nova-durable-public-smoke.json` (no credentials).
This is a concrete HTTP/MCP client run; Claude Code acceptance is still separate.

The remaining sections describe the earlier ephemeral migration. Its eight-hour
grant and restart/reload revocation behavior has been superseded by this update;
historical load results do not measure the new persistence path.

## Historical migration evidence

Local verification updated September 25, 2026 (America/New_York).

## Migration

- Elixir owns browser WebSockets and one supervised session per canvas. Bandit/WebSock preserves the original JSON protocol; Phoenix Channels and LiveView are not required.
- The TypeScript adapter retains public HTTP/MCP, the official MCP SDK, and the single source of command schemas/instructions. Internal requests require a separate service secret. Generated frames never receive it.
- Only hashed owner, pairing, and agent credentials are retained in the credential index. Pairing is single use with a ten-minute deadline; claimed access expires after eight hours. Disconnect/reload/session loss revokes access.
- A temporary session process is never restarted with empty receipt history. Index loss restarts the session subtree, invalidates old grants and closes sockets. The browser still owns saved tools.
- Per-session serialization, bounded operation history, a bounded number of duplicate waiters, expected revisions and browser acknowledgements prevent false success and automatic repeated effects. Timeout or malformed commit receipts block further commands until fresh pairing. Browser rendering remains authoritative.
- Production routing sends WebSockets directly to Elixir; Node holds no socket proxy or session map. The Compose edge blocks private RPC routes and replaces the trusted client-IP header. A separate random service secret protects private RPC even on its internal port.

## Verification completed

| Boundary | Result |
| --- | --- |
| Elixir formatting and compilation with warnings as errors | Passed |
| ExUnit | 14 passed: concurrent claims, offline claims, expiry, acknowledgements, deduplication, timeouts, forged/stale/oversized receipts, errors, revocation, session crash, socket loss, index crash |
| TypeScript tests against real Elixir HTTP/WebSockets | 14 passed: 12 integration cases plus two canvas tests, including socket ownership and admission limits |
| Next production build and TypeScript checking | Passed with the final JavaScript configuration and generated skill |
| Playwright desktop Chromium and iPhone WebKit | 16 passed against local Node + Elixir: screenshot QR discovery, instructions, HTTP/MCP, React/HTML CRUD, feeds, scripts, isolation, stale/duplicate commands, reload and failed-update recovery |
| Packaged release | Passed: production images built; all 16 browser tests passed behind Caddy; private RPC blocked; actual Elixir release restart returned unknown outcome, closed the socket and revoked the previous grant |
| Production dependency audit | No known vulnerabilities found |
| GitHub Actions | Workflow added; no hosted run or green hosted CI claim |

The packaged test (`pnpm --dir Web test:container`) runs the same browser suite behind Caddy and then restarts the actual Elixir release during a pending command. It observed an unknown outcome, a closed socket, and rejection of the old grant. It also verified that `/internal/*` is inaccessible from the public edge. The latest passing log is `reports/local/nova-elixir/container-qr-rotation-reuse.log` (local, ignored).

## Automatic QR expiry refresh

Unclaimed sessions terminate with a distinct pairing-expired reason after removing their credentials. The socket maps only that reason to close code 4001, which makes the waiting browser request a fresh owner session, socket and QR. Active grants, manual disconnects, crashes and ordinary network failures do not auto-reconnect. No commands are replayed. A claim accepted before the original pairing deadline replaces that deadline with the grant deadline, preserving the connection.

ExUnit checks real expiry, its close-code mapping, and a claim surviving its original pairing deadline. The added desktop/mobile browser cases accelerate only the expiry close signal while using real replacement sessions, HTTP claims, revocation and browser rendering; they also check that claimed sessions and explicit disconnects do not re-pair. This avoids claiming that the browser test waits ten minutes. The packaged test additionally creates a short-lived session through the Elixir release RPC and observes actual expiry through Socket and Caddy: close code 4001, then rejection of the expired pairing code. This caught and fixed a terminate callback that had been replacing the expiry signal with normal revocation.

The final container run reused the already-built web image and rebuilt the corrected Elixir release image. A redundant full web-image export encountered a Docker cache snapshot error; no application code or dependency build failed. `NOVA_QUALIFY_SKIP_BUILD=1` explicitly reuses qualification images for this diagnostic run; CI still builds all images by default.

## Transport load evidence

`pnpm --dir Web test:load` started an isolated Elixir service with capacity explicitly raised to 512. It used real HTTP and WebSockets with **synthetic acknowledgements**, not rendered components.

- 512 simultaneously connected and claimed canvases.
- 1,024 concurrent duplicate requests produced exactly 512 commands.
- P50 8.77 ms, P95 11.14 ms for the paired requests, in batches of 32 canvases.
- BEAM-reported allocated memory: 46.3 MiB before connections, 62.5 MiB while idle, 70.4 MiB with 512 retained operation receipts.
- After revocation: zero rooms, sockets and operation records; 52.8 MiB allocated memory.

Raw results: `reports/local/nova-elixir/load.json` (local, ignored). These measurements exclude kernel/TLS/proxy memory, are a short local test rather than a soak test, and do not establish a speedup over Node. Default production admission remains 128 canvases and 2,000 total mutation records until deployment-specific qualification justifies raising it.

## Beta fixes and agent evidence

- Converted the Next configuration to `next.config.mjs`, retaining JSDoc types. The Linux runtime crashed while loading the native compiler for a TypeScript config; the production server no longer needs that compiler to read its configuration. The rebuilt production image passed the full packaged qualification.
- The launcher uses installed Elixir dependencies before attempting downloads. It handles shutdown during startup, stops only its own Docker container, and Playwright sends graceful SIGTERM on exit. Qualification containers were removed after the completed run.
- `/agent` links to the full guide at `/SKILL.md`, which includes optional project installation commands for Codex and Claude Code. Installation remains unnecessary for first use and does not grant access. Schemas and examples still come from the actual command definitions.
- The app on port 3000 was replaced with the verified Node + Elixir launcher, and `/healthz` returned healthy.
- **Codex local HTTP control passed:** this agent inspected the in-app browser screen, followed its readable pairing link, created a React focus counter, set persistent count to 5 using `execute_script`, edited the heading in place, checked paint acknowledgements and saved state, and visually confirmed the result. A manual browser click then changed the count to 6.
- **Claude Code remains unqualified:** the September 25 real screenshot acceptance attempt returned HTTP 401 because its OAuth login had expired, before any canvas claim. Re-authenticate the CLI and rerun `node Web/script/qualify-claude.mjs`. A CLI status saying logged in is insufficient evidence of usable inference access.

## Remaining beta release gates

The local deployment package is qualified. Public HTTPS hosting/domain selection, a real external-network agent run, and successful Claude Code acceptance remain open. The CI workflow is present but has not run on GitHub. Nothing has been committed, pushed, or publicly deployed by this change. Do not advertise other agent clients as tested.

The Xcode DerivedData cleanup and Colima restart recovered the local build environment. This is environment recovery, separate from application deployment. No performance comparison against a Node-only implementation has been made.

## Reproduce

```sh
pnpm --dir Web test:connections
pnpm --dir Web test
pnpm --dir Web typecheck
pnpm --dir Web build
pnpm --dir Web e2e
pnpm --dir Web test:load
pnpm --dir Web test:container
```

Native code and shared renderer source were unchanged, so native Swift/iOS verification is outside this migration. Public HTTPS reachability and real external-agent qualification remain separate from local browser/transport evidence.
