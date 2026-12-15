# Legacy Nova deployment

For a new Canvas server, follow the [self-hosting guide](../../self-host/README.md).
The files here support older Nova installations. Replace the example domains
and provision your own credentials before using them. Keep application ports
private and preserve the `nova-state` volume across upgrades.

## Runtime configuration

Create `/opt/nova/secrets/runtime.env` with mode 0600 on the server:

```dotenv
NOVA_PUBLIC_ORIGIN=https://nova.ardabot.ai
NOVA_CONTROL_SECRET=<random value of at least 32 characters>
NOVA_TURNSTILE_SITE_KEY=<public widget site key>
NOVA_TURNSTILE_SECRET=<private Turnstile secret>
```

Store the remotely managed tunnel token in
`/opt/nova/secrets/tunnel-token`, also mode 0600. The tunnel config routes only
`nova.ardabot.ai` to `http://edge:8080`, followed by an HTTP 404 catch-all.
Turnstile is optional: leave `NOVA_TURNSTILE_*` unset and `NOVA_REQUIRE_BROWSER_CHECK=0` (Compose default) so Cast Streaming `/appliance` can show pairing without a human checkbox. Set both Turnstile secrets and `NOVA_REQUIRE_BROWSER_CHECK=1` only when ordinary browser homepage admission should challenge.
Only ordinary browser canvas creation (homepage `/`, `/connect-local`) requires proof. The `/appliance` Cast Streaming presentation admits via cast launch-ticket without Turnstile so headless host capture can show pairing. The backend verifies its hostname
and `nova_canvas` action using canonical Cloudflare Siteverify. Tokens are single
use; a provider outage fails closed. HTTP and MCP agents never see a challenge.

The app allows 10 creation attempts and 30 claim attempts per source IP per
minute, including failed attempts. HTTP and MCP share the claim budget. The
general adapter budget is 300 requests per IP per minute. These in-memory limits
reset on a restart. Elixir defaults to 128 canvases and 2,000 retained operations.
These bounds limit resource consumption; they are not a guarantee against a
distributed denial of service. Cloudflare's edge protections apply only when
using the proxied tunnel route, not a direct HTTPS route.

## Agent access

If your reverse proxy challenges programmatic requests, check access against
your own server with `node Web/script/check-agent-access.mjs https://canvas.example.org`.
The check does not claim a screen. Review `cloudflare-agent-access.json` before
adapting it to your domain and security policy.

## Deploy / move servers

The legacy direct deployment uses **both** Compose files. Include
`-f Web/deploy/compose.direct.yaml` when maintaining the stack. Do not remove its
`direct` service as an orphan during an application deployment.

### Temporary direct HTTPS ingress

`compose.direct.yaml` adds a separate Caddy listener on TCP 80/443. It uses a
public ACME certificate, keeps Node/Elixir private, blocks `/internal`, and
overwrites `X-Nova-Client-IP` with the TCP peer address instead of trusting
Cloudflare/client headers. Its certificate state uses separate persistent volumes.
Nova's existing authentication, rate limits, and browser-only Turnstile admission
remain enabled. Direct traffic no longer receives Cloudflare's proxy protections.

```sh
docker compose --env-file /opt/nova/secrets/runtime.env \
  -f Web/deploy/compose.yaml -f Web/deploy/compose.direct.yaml up -d --no-deps direct
```

Before changing DNS, allow TCP 80 and 443 in the existing DigitalOcean firewall
without changing its restricted SSH rule. To obtain a certificate while the
tunnel is still active, temporarily forward `/.well-known/acme-challenge/*` in
the tunnel Caddy listener to `direct:80` (after its trusted-peer check). Restore
the original tunnel Caddyfile after issuance. Verify the direct certificate and
routes using `curl --resolve nova.ardabot.ai:443:192.0.2.20`, without `-k`.

Then replace only Nova's tunnel CNAME with an **unproxied / DNS-only A record**
for `nova.ardabot.ai` pointing to `192.0.2.20`. Changing the proxy toggle on
the existing tunnel CNAME alone is insufficient. Keep the tunnel running during
DNS propagation. The public origin stays the same, preserving browser storage.
Run the agent edge checks again through normal DNS and qualify HTTPS/WSS.

Rollback: restore the proxied CNAME and original tunnel ingress, wait for DNS
propagation, then stop `direct` and remove only the two new inbound firewall
rules. Preserve both the TLS volumes and `nova-state`.

Direct ingress was enabled on 2026-09-26. A public Let's Encrypt certificate was
issued and verified without bypassing TLS validation. The normal public DNS route
passed all 56 agent-access checks, including Python's default HTTP signature.
Direct WSS upgraded successfully and rejected an invalid owner token with 1008.
A real browser completed Turnstile and displayed a fresh QR; Python urllib
claimed it, created an HTML component with browser acknowledgement, and executed
a live DOM update that was visibly verified. The disposable component and grant
were cleaned up afterward. Local evidence: `reports/local/nova-direct-https-smoke.json`
and `reports/local/nova-agent-edge-direct.log`. This is transport/canvas smoke
evidence, not qualification of every agent provider's egress network.

Manual (host-built) path, still valid for config changes and new hosts.
Copy `Web/`, `Canvas/`, and `.dockerignore` to `/opt/nova/app`, excluding
`node_modules`, `.next`, `.env*`, logs, reports, `_build`, and `deps`. Build on the
target architecture. Do not copy personal app credentials or native workspaces.

```sh
cd /opt/nova/app
docker compose --env-file /opt/nova/secrets/runtime.env -f Web/deploy/compose.yaml -f Web/deploy/compose.direct.yaml build
docker compose --env-file /opt/nova/secrets/runtime.env -f Web/deploy/compose.yaml -f Web/deploy/compose.direct.yaml up -d
docker compose --env-file /opt/nova/secrets/runtime.env -f Web/deploy/compose.yaml -f Web/deploy/compose.direct.yaml ps
curl --fail https://nova.ardabot.ai/healthz
```

Do not print resolved Compose configuration: it contains runtime secrets.
Keep the preceding release's image IDs for rollback. Preserve the `nova-state`
volume and `NOVA_CONTROL_SECRET`; never run `down --volumes` on production or
rotate that key during deployment. Back up both privately. A missing volume loses
pairings; a wrong key fails startup rather than silently resetting credentials.
The first upgrade from the old ephemeral service needs one fresh pairing. Later
releases resume durable pairings automatically. Rollback to an old release cannot
restore durable grants; its users would need fresh pairing.
To move to an ARM64 host, provision the same private files there, build ARM64 images,
then stop the old service and tunnel, copy the pairing volume with its permissions
and stable service key, and start the new connector. Never have two
independent Nova backends on one tunnel: connection state is intentionally local
to one replica. DNS and the public origin can stay the same.

## CLI downloads and programmatic clients

The canonical CLI download origin is `https://downloads.ardabot.ai/`, a custom
Workers domain configured in `Distribution/downloads/wrangler.jsonc`. The old
workers.dev URL remains available for existing links but its browser-signature
filter can reject Python urllib with error 1010; agents should use the canonical
origin, not spoof a browser user agent.

The downloads host uses the example in
`cloudflare-download-access.json`: skip Browser Integrity Check only for GET/HEAD
on this exact download host. Request logging stays enabled. It does not skip
other custom rules, rate limits, managed rules, bot rules, or DDoS protection.

Verify after releases with `python3 Distribution/script/check-downloads.py`.
This uses Python's default user agent and normal TLS verification, verifies the
archive SHA-256, and compares the bundled and published skill. Current product
install is native `nova-cast` 0.4.0 plus Chrome. A 2026-09-29 check also passed
for the then-published CLI 0.1.4 archive.

Native `nova-cast` binaries are built by `.github/workflows/cast-cli.yml` and
uploaded as GitHub Actions artifacts. Publishing them onto this origin is still
manual: download the artifacts, run
`python3 Distribution/script/package-native-cli.py --bin-dir ./artifacts`, and
wrangler-deploy `Distribution/downloads`. `latest.json` lists `native.binaries`
only — there is no Node/Python tarball on the install path.
`package-native-cli.py` rewrites `latest.json` as native-only metadata
(no Node `archive` / `requires` / version), regenerates `index.html` and
`SHA256SUMS`, and copies `LocalConnector/SKILL.md` to
`downloads/public/SKILL.md` so the linked agent skill is nova-cast 0.4.0
plus Chrome. Preferred archive names:
`nova-cast-VERSION-aarch64-apple-darwin.tar.gz`,
`nova-cast-VERSION-x86_64-apple-darwin.tar.gz`,
`nova-cast-VERSION-x86_64-unknown-linux-gnu.tar.gz`,
`nova-cast-VERSION-x86_64-pc-windows-msvc.tar.gz`. Do not publish from CI.

The Worker records anonymous `download_started` events to the selected PostHog
project when `POSTHOG_PROJECT_TOKEN` is set. Host is wrangler var
`POSTHOG_HOST` (`https://us.i.posthog.com`). Put the token in a secret, never
in git:

```sh
cd Distribution/downloads
npx wrangler secret put POSTHOG_PROJECT_TOKEN
```

Without the token the Worker still serves archives and does not initialize
PostHog. See `Distribution/downloads/README.md`.
