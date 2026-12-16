# Contributing to Canvas

You can contribute a bug report, a documentation fix, a regression test, or
code. Use [private reporting](SECURITY.md) for anything that could expose a
screen, credential or private session.

## Make a first change

1. Fork the repository if you do not have write access. Clone your fork,
   open the repository root and run `git switch -c fix/short-description`.
2. Follow the [local quick start](README.md#run-locally). Use a new browser
   profile and disposable screens. Leave occupied displays alone.
3. Reproduce the problem. For example, to work on the pairing screen, edit
   [Nova.tsx](Web/components/Nova.tsx) and [globals.css](Web/app/globals.css).
   Add coverage in [pairing-layout.spec.ts](Web/e2e/pairing-layout.spec.ts).
4. Run the relevant checks below. Run `git diff --check` and review
   `git status --short` before staging just the files you intend to change.
5. Commit with your own Git identity, push your branch, and open a pull
   request against `main`. Include the user-visible change, reproduction
   steps, commands run and any untested paths. Distinguish browser emulation
   from hardware testing.

Keep each change focused. A new interface should work through the existing
HTML, CSS, JavaScript or React surface. Put optional templates and community
integrations in extensions. Preserve independent screen sessions, revocation,
and existing wire identifiers. UI chrome is lowercase and grayscale. Leave
user-authored content and credentials intact.

## Checks by area

Run these from the repository root. Follow [local development](docs/local-development.md)
for tool versions and the container alternative. The [CI workflow](.github/workflows/check.yml)
lists the complete jobs.

### Browser client, renderer and connection service

```sh
pnpm --dir Canvas install --frozen-lockfile
pnpm --dir Web install --frozen-lockfile
pnpm --dir Web exec playwright install --with-deps chromium
pnpm --dir Web test:connections
pnpm --dir Web test
pnpm --dir Web typecheck
pnpm --dir Web build
pnpm --dir Web e2e --project=chromium pairing-layout pairing-expiry
```

The browser tests start a disposable stack on ports 3100 and 3101. Omit
the file filters for the complete Chromium suite. For shared renderer
changes also run `pnpm --dir Canvas test` and `pnpm --dir Canvas build`.
For Next.js API changes read the installed guides in
`Web/node_modules/next/dist/docs/`.

Edit agent instructions in [Web/control](Web/control) and run
`node Web/script/build-skill.mjs`. Include all three generated skill copies
in your change. Keep credentials and preview links out of examples.

### Relay, native clients and distribution

Run the commands for the component you changed. The relay uses Node 24.
The CLI and sink use the stable Rust toolchain. Run the relay suite on Linux:
its admission fixtures use multiple 127/8 source addresses, which do not all
bind by default on macOS. From a Mac with Docker, you can run the relay tests
without changing the host network:

```sh
docker run --rm --mount "type=bind,src=$PWD,dst=/src,readonly" -w /src \
  node:24-bookworm-slim sh -c 'node --test DisplayRelay/private-control.test.mjs DisplayRelay/test/*.test.mjs'
```

```sh
node --test DisplayRelay/private-control.test.mjs DisplayRelay/test/*.test.mjs
cargo test --locked --manifest-path LocalConnector/cli/Cargo.toml
cargo test --locked --manifest-path LocalConnector/cast-sink/Cargo.toml
node --test Distribution/downloads/src/*.test.mjs
```

After changing the private control UI, run
`node LocalConnector/private-media/build-relay-ui.mjs` and include the
resulting relay asset. For [Android](LocalConnector/android-receiver/README.md),
install JDK 17, Gradle 9.4.1 and the Android SDK packages listed in CI. Run
`LocalConnector/android-receiver/build.sh :app:testDebugUnitTest`.

### Deployment and documentation

Validate the [self-hosted stack](self-host/README.md) with
`docker compose --env-file self-host/.env -f self-host/compose.yaml config --quiet`.
Use a separate project and disposable credentials. Check links relative to
the document containing them. Never attach raw logs, QR photos, access links,
private screenshots, device records or signing material to a public report.

## Licensing

Contribute only work you have the right to share under the [MIT license](LICENSE).
Preserve existing attribution. Document any new third-party assets and licenses
in [third-party notices](THIRD_PARTY_NOTICES.md).
