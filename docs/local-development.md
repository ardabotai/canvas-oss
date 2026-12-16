# Local development with Docker Compose

Install OpenSSL and Docker with the Compose plugin. Start the Docker engine
and run this command from the repository root. On macOS, keep the checkout in
a directory shared with your Docker VM (typically under your home directory).
The development containers bind-mount the source; a checkout under an unshared
`/tmp` will not work.

```sh
./script/dev.sh
```

Open http://127.0.0.1:3000. For background operation use
`./script/dev.sh up --build -d`; follow logs with `./script/dev.sh logs -f` and stop
with `./script/dev.sh down`.

The helper generates a private, ignored `.env.development` with a random local
service key. Keep this file to reopen existing encrypted pairing state. To use a
different local port, edit `NOVA_DEV_PORT` in that file and recreate the stack.
No cloud credentials or host Node/Elixir installations are required.

If several projects share Colima, you can give Canvas a dedicated VM
without changing your global Docker context.

```sh
colima start nova-cast-dev --activate=false --cpu 4 --memory 8 --disk 40
DOCKER_CONTEXT=colima-nova-cast-dev ./script/dev.sh up --build -d
```

Use the same `DOCKER_CONTEXT` for subsequent helper commands. Host ports must
still be unique across VMs. During validation the shared 8 GiB VM had only
101 MiB available and stopped responding; an isolated runtime avoids competing
with other projects for that VM's resources.

Compose runs Next.js in development mode, the Elixir connection service, and
Caddy. Only Caddy is published, on loopback; it routes both HTTP and the browser
WebSocket. Source directories are bind-mounted. Linux dependencies, Next caches,
renderer bundles, and encrypted pairing state use separate named volumes so host
dependencies are not reused inside containers.

Web UI edits reload through Next.js with Webpack polling, which also works when
the Docker VM does not forward filesystem events from the Mac. After editing the shared `Canvas/` renderer,
custom Node server/control modules, or Elixir code, run
`./script/dev.sh restart web connections` to rebuild/reload those processes.
Dependency lockfile changes are installed at container startup. Dockerfile changes
need `./script/dev.sh up --build -d`.

The local stack sets `NOVA_DEV_DISABLE_STRICT_MODE=1`: React development effect
replay currently disrupts tab-lock ownership and loses the claimed connection on
reload. This workaround is development-only; production configuration is unchanged.
Remove the flag when qualifying a fix to replay-safe tab initialization.

Run checks inside the development containers:

```sh
./script/dev.sh exec web pnpm --dir Canvas test
./script/dev.sh exec web pnpm --dir Canvas build
./script/dev.sh exec web pnpm --dir Web typecheck
./script/dev.sh exec connections env MIX_ENV=test mix test
```

Web tests include browser-based preview fixtures. Install Chromium and its system
libraries in the development container before running them (repeat after the web
container is recreated):

```sh
./script/dev.sh exec web pnpm --dir Web exec playwright install --with-deps chromium
./script/dev.sh exec web pnpm --dir Web test
```

The development Compose file is `compose.dev.yaml`. `Web/compose.yaml` remains
the separate packaged production-style stack. Run the native Cast CLI and physical
receiver checks on the host using their component guides.

## Without Docker

Use Node 22.18 or newer, pnpm 10, Elixir 1.18 and Erlang/OTP 27. From the
repository root, install the renderer dependencies before the Web dependencies.

```sh
pnpm --dir Canvas install --frozen-lockfile
pnpm --dir Web install --frozen-lockfile
(cd Web/ConnectionService && mix local.hex --force && mix local.rebar --force && mix deps.get)
pnpm --dir Web dev
```

The Web server listens at http://127.0.0.1:3000. The launcher starts the
connection service on port 3001. To change the pair, run
`PORT=3200 pnpm --dir Web dev` for ports 3200 and 3201. Use the displayed
origin exactly when pairing. A local development server needs no external
AI provider configuration.

Use the [contributor guide](../CONTRIBUTING.md) for native and browser tests.
The local development profile does not include the screenshot worker or
native display relay. To run those services together with HTTPS, follow
[self-hosting](../self-host/README.md).
