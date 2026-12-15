# Private draft screenshots and OAuth

Enable `Web/deploy/compose.preview.yaml` alongside the deployment's existing
compose files. It adds `/mcp/oauth` and the isolated worker used by the
first-class `screenshot_draft` command (hosted MCP, HTTP `/control/screenshot_draft`,
and the Node CLI). Legacy `/mcp` keeps its scoped argument credentials.
`/agent.json` lists `screenshot_draft` with the other canvas commands.

The OAuth SDK supplies discovery, dynamic registration, PKCE S256 and token
endpoint validation. Human consent claims one fresh pairing code. One-hour access
tokens and rotating refresh grants (30-day absolute lifetime) map to that screen.
Screen disconnect still revokes every command at the connection service. Reusing
a refresh token revokes its token family. Clients, authorization codes and grants
persist in an AES-GCM encrypted, mode-0600 file; the key derives from the service
secret and origin. Losing/changing either invalidates stored OAuth credentials.
Consent transactions expire in ten minutes; codes expire in one minute. All maps
are bounded. Without a configured state path, local test grants are ephemeral.
No account-wide screen discovery or OAuth multi-screen grant is implied.

`screenshot_draft` requires draftID and expectedVersion (and controlToken on the
legacy `/mcp` endpoint). The service verifies the exact draft before and after
rendering and returns MCP PNG image content plus dimensions, diagnostics and
limitations. Without a live draft the tool returns `draft_unavailable`.
Screenshots do not publish. Source, state and supplied data pass to the isolated
worker; owner/agent credentials and preview-link capabilities never do.

The worker uses the existing ComponentFrame and renderer, a new browser per job,
12-second process deadline, one concurrent job, capped dimensions/output, blocked
HTTP/WebSocket egress, and an internal-only Docker network. It has no secrets,
mounts or control-network access. External assets/feeds and media are therefore
absent; use a private browser preview and live TV checks for those. This is not a
pixel capture of the user's device. Container resource limits are part of the
security boundary; do not run untrusted production renders in the web container.

Local verification: `pnpm --dir Web prepare:renderer`, `pnpm --dir Web test`,
`pnpm --dir Web typecheck`, `pnpm --dir Web build`, and Chromium E2E. Local screenshot
tests use installed Playwright Chromium. Container qualification and real OAuth
client qualification are separate release gates.
