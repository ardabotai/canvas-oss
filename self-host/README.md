# Host Canvas on your own domain

This profile builds the browser client, HTTP/MCP server, Elixir session
service, isolated preview worker and native display relay from this repository.
Caddy serves them on one HTTPS hostname. No ArdaBot credentials, external
Docker networks, separate database, or cloud provider account are required.

**Start with a browser.** Once the stack is up, a browser on another machine
can open your URL and pair with an agent that can reach it. Stock Android
and Cast clients have additional origin settings. See [Native displays](#native-displays).

## 1. Prepare the server

Use a Linux host with Git, Docker Engine, Docker Compose v2 or newer, OpenSSL
and curl. Allow room for the Node, Elixir and Chromium images and build
caches. On a small machine, build the services one at a time.

- Point a DNS A record such as `canvas.example.org` at the server. If you
  publish an AAAA record, the host must also be reachable over IPv6.
- Allow inbound TCP ports **80 and 443** to Caddy. Keep the application,
  session, relay and preview ports private. This profile assumes a direct
  connection to Caddy. It does not need a tunnel or another proxy.
- Use a dedicated hostname. The base stack allows visitors who can reach
  it to create screens and use the relay. For a restricted installation,
  limit access at your network perimeter and plan certificate validation
  accordingly. Review the bundled support, terms and privacy pages before
  offering your instance to other people.

## 2. Build and start

Replace `canvas.example.org` with your hostname, without a scheme, path or port.
Use a checkout of the revision you intend to run.

```sh
git clone https://github.com/ardabotai/canvas-oss.git
cd canvas-oss/self-host
./init.sh canvas.example.org
docker compose config --quiet
docker compose build
docker compose up -d --wait
docker compose ps
```

The initializer creates a private, ignored `.env` file with your domain and a
random service secret. It refuses to replace an existing file. Keep this file
across deployments. The Web server and connection service share its secret.
Do not paste the output of an unfiltered Compose configuration into a report.

Caddy requests a certificate automatically. Only Caddy publishes host ports.
The preview worker has its own internal network, no persistent state, and
no control secret. Keep one replica of each service. In-memory invitations
and streaming sessions belong to a single Web process.

## 3. Verify the installation

```sh
origin=https://canvas.example.org
curl -fsS "$origin/healthz"
curl -fsS "$origin/display/healthz"
curl -fsS "$origin/agent" | head -n 8
curl -sS -o /dev/null -w '%{http_code}\n' "$origin/internal/metrics"
```

Both health checks should report `"ok":true`. The agent guide should use
your hostname. The final command must return **404**. Stop and fix routing
if the internal endpoint is accessible.

Open your URL in a fresh browser profile. Copy the pairing instructions to
your agent privately. Ask it to create a simple clock, inspect the draft and
publish it. Confirm the clock appears, then disconnect from the screen menu.
The previous agent should lose access. Avoid sharing the replacement QR.

| Path | Destination |
| --- | --- |
| `/`, `/agent`, `/mcp`, `/control/*`, `/render-socket` | Web client, control API and browser streaming |
| `/control/socket` | Elixir session WebSocket, before the general Web route |
| `/display/*` | Native display relay |
| `/internal/*` | Blocked at the edge |

## Native displays

The [relay](../DisplayRelay/README.md) runs in this stack. A browser
screen uses the Web pairing flow and needs no separate receiver or CLI.
The supplied Android APK, hosted installer and Cast registration target
ArdaBot infrastructure. Hosting a server does not retarget those downloads.

For a private Android installation, use a dedicated source checkout and build
both clients for your own trusted origin. Use fresh device and computer profiles
so credentials from another installation stay separate.

1. Set `ORIGIN` in [RelaySession.java](../LocalConnector/android-receiver/app/src/main/java/local/skylight/novakiosk/RelaySession.java)
   to your HTTPS origin without a trailing slash. Update the expected host
   in [RelaySessionTest.java](../LocalConnector/android-receiver/app/src/test/java/local/skylight/novakiosk/RelaySessionTest.java).
   Follow the [Android build guide](../LocalConnector/android-receiver/README.md)
   and use your own signing identity.
2. In the [native host policy](../LocalConnector/cli/src/host/protocol.rs),
   set `PRODUCT_PRESENTATION_URL` to your exact `https://canvas.example.org/appliance`
   URL. Keep the exact allowlist check. The relay origin and renderer origin
   are independent. Build the CLI from the repository root with
   `cargo build --locked --release --manifest-path LocalConnector/cli/Cargo.toml --bin canvas`.
3. On the computer you selected to render, use that binary and pass your
   origin explicitly. Keep the pairing file private.

```sh
canvas display-connect --origin https://canvas.example.org \
  --screen kitchen --computer render-host --pairing-file /private/display.png
canvas display-status --screen kitchen
```

The relay's hosted guide and installer reference the public distribution.
Use your own builds for this flow. The standalone profile ships no native
download binaries and does not register a Google Cast receiver or TURN server.
See [Cast setup](../Web/docs/cast.md) for the separate registration process.

## Update, back up and roll back

Run Compose commands from this directory using the same project name and
`.env`. Keep a copy of the current Git revision and images before upgrading.
Schedule restarts when displays are idle. Active streams may need approval again.

| Keep | Why |
| --- | --- |
| `.env` and the hostname | Service key and origin used for stored grants |
| `sessions` and `connectors` | Encrypted browser pairing and connector state |
| `devices` | Native registration database and its master key |
| `tls` and `config` | Caddy certificate and configuration data |
| Browser site data | Saved workspace on each display |

For a consistent backup, stop the stack with `docker compose stop`, back up
the named volumes and `.env` together to private storage, then run
`docker compose start`. Use `docker compose config --volumes` to list the
logical names. Docker prefixes them with the project name. Do not use
`down -v` for an upgrade.

```sh
git rev-parse HEAD
git fetch origin
git switch --detach YOUR_REVIEWED_REVISION
docker compose config --quiet
docker compose build
docker compose up -d --wait
```

Repeat the health and disposable pairing checks. If they fail, switch back to
the saved revision, rebuild, and repeat the start command. If a state migration
is incompatible, stop all writers before restoring the matching private backup.
Restore the original key together with the volumes.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Certificate unavailable | Check DNS, IPv6 and both public ports. Inspect `docker compose logs --tail=50 edge` locally. |
| Browser never shows a QR | Check `/healthz`, the exact HTTPS hostname and the WebSocket route. |
| Preview fails | Check `docker compose ps` and the preview worker's memory budget. Keep its network isolated. |
| Relay healthy, native display missing | Verify the receiver, pairing file, CLI relay origin and renderer URL all point to your host. |
| Pairings missing after an update | Check the Compose project name, state volumes and original secret before issuing new pairings. |
