# ArdaBot production deployment

For a new server, follow the [standalone self-hosting guide](../self-host/README.md).
This profile assumes ArdaBot’s existing private networks and state.

Canvas is the public product at https://canvas.ardabot.ai. The existing Nova
origin stays available for installed clients and saved pairing links. Protocol
headers, internal package IDs and private state paths retain their stable names.
The `canvas` CLI and `nova-cast` compatibility alias share one binary and state.

The Canvas web and connection services run as a separate Compose project on the
existing DigitalOcean server. This keeps existing Nova sessions and its updater
unchanged. The cloud display relay remains shared, with its persistent device
volume; do not replace that volume. New QR links use the Canvas public origin.

## Release a matched set of images

Keep the existing private environment file at `/opt/canvas/secrets/runtime.env`
(mode 600) with its original `CANVAS_CONTROL_SECRET`. Set a unique
`CANVAS_RELEASE` for each revision. Run these checks from the repository root
on a build host with the Web and Canvas dependencies and Chromium installed.

```sh
pnpm --dir Web test
pnpm --dir Web typecheck
pnpm --dir Web build
(cd Web/ConnectionService && mix test)
pnpm --dir Web exec playwright test --project=chromium browser-stream pairing-layout pairing-expiry connected-empty-layout controls.spec media.spec authored-canvas
export CANVAS_RELEASE="$(git rev-parse --short HEAD)"
CANVAS_CONTROL_SECRET=build-only-placeholder-never-use-at-runtime docker compose -f CanvasDeploy/compose.yaml build
docker image save "canvas-web:$CANVAS_RELEASE" "canvas-connections:$CANVAS_RELEASE" "canvas-preview:$CANVAS_RELEASE" | gzip > "canvas-$CANVAS_RELEASE.tar.gz"
```

Transfer the archive and matching deployment files over a private channel.
Load the archive with `docker image load`. Use the same release tag on the
destination. Retain the previous images, Compose file and backups of both
Canvas state volumes. Validate the external networks and existing proxy before
the scheduled cutover. From the repository root on the deployment host run

```sh
: "${CANVAS_RELEASE:?Set the exact loaded image tag}"
export CANVAS_RELEASE
docker compose --env-file /opt/canvas/secrets/runtime.env -f CanvasDeploy/compose.yaml config --quiet
docker compose --env-file /opt/canvas/secrets/runtime.env -f CanvasDeploy/compose.yaml up -d --no-build
```

The existing Caddy catch-all forwards `/render-socket` upgrades to canvas-web.
Keep `/control/socket` on canvas-connections and `/display/*` on the existing
display relay. Run one web replica because invites and relay pairs live in
memory. Allow for up to 64 browser streaming sockets (32 pairs) and budget
bandwidth for relayed video. Invitations expire after two minutes. No extra
public port is needed. The preview worker runs on its own internal network
without state mounts, public access or control credentials.

## Release checks

- Check `/healthz`, then use a fresh disposable browser screen to test pairing,
  first paint, a checked draft screenshot, publishing and disconnect revocation.
- Exercise Chrome tab sharing on two physical devices over HTTPS, with and
  without a direct peer route. Check tab audio, recovery after closing the host,
  reconnect and the target low-power browser. Test permitted provider embeds
  and blocked playback separately. Never take over a busy display.
- If the checks fail, restore the previous Compose file and matched image tags
  and run the same update command. Keep volumes and secrets intact. An active
  browser stream ends on restart and must be approved again.

Brand sources and SVG exports are in Design/canvas. The public downloadable kit
and font license are in Web/public/brand/canvas. `Web/script/build-brand-icons.mjs`
regenerates browser/PWA icons from the checked-in Canvas icon source.
