# canvas

Give your AI agent a screen. Ask for a timer, a live dashboard, or an interactive
tool. Your agent writes HTML, CSS, JavaScript, or React, inspects a private
preview, then publishes it to the browser. You can keep working in the same chat.

**[Open Canvas](https://canvas.ardabot.ai)** · [Run locally](#run-locally) · [Host your own server](self-host/README.md) · [Contribute](CONTRIBUTING.md) · [Documentation](docs/README.md)

This repository contains the **browser client, native clients, and servers**.
The browser path needs no CLI, Cast device, or model API key. Bring an agent
that can make HTTP requests or use the Model Context Protocol (MCP).

## Try it

1. Open [canvas.ardabot.ai](https://canvas.ardabot.ai) on the screen you want to use.
2. Choose **copy instructions** and send them privately to your agent. You can
   also send a photo of the QR code.
3. Ask *“Make a 10-minute kitchen timer with start, pause, and reset.”*
4. Try *“Add two minutes.”* The timer can change in place.

Each screen has its own pairing. **Anyone who has a valid pairing link can
claim that screen first** and read or change its existing workspace. Keep QR
photos, links, and access tokens out of public messages and issue reports.

On a screen with content, a small badge appears after 30 seconds of inactivity.
The agent supplies the name, so treat it as a label. Inactivity never releases
control. Choose **··· → Disconnect** to revoke access. The displayed content
stays in place and a new, single-use QR appears in the corner after 30 idle
seconds. It refreshes every ten minutes while unclaimed. Tap the QR or choose
**··· → pairing instructions** to enlarge it.

## Run locally

Install Git, Docker with Compose, and OpenSSL. From a POSIX shell on Linux,
macOS, or Windows with WSL, run the following.

```sh
git clone https://github.com/ardabotai/canvas-oss.git
cd canvas-oss
./script/dev.sh up --build -d
./script/dev.sh ps
```

Open [127.0.0.1:3000](http://127.0.0.1:3000) when the Web service is healthy.
Check the connection to the session service with
`curl -fsS http://127.0.0.1:3000/healthz`. You should get `{"ok":true}` and see
a pairing QR in the browser. Follow the same pairing steps using an agent
running on this computer. A remote agent cannot reach your loopback address.

- **Still starting?** Run `./script/dev.sh logs --tail=50 web connections`.
- **Port 3000 busy?** Change `NOVA_DEV_PORT` in the generated
  `.env.development`, rerun the start command, and use the new port.
- **Done?** Run `./script/dev.sh down`. Keep the generated secret file and
  volumes to resume local pairings.

The development stack runs the browser client, HTTP/MCP server, connection
service, and local proxy. For Node and Elixir setup, see
[local development](docs/local-development.md). For HTTPS, isolated draft
screenshots, persistent sessions, and the native display relay, use the
[self-hosting guide](self-host/README.md).

## Find your way around

| What you want to change | Start here |
| --- | --- |
| Browser UI, pairing overlay, PWA | [Web/components](Web/components) and [Web/app](Web/app) |
| HTML and React rendering | [Canvas](Canvas/README.md) |
| HTTP and MCP tools, agent instructions | [Web/control](Web/control) and [Web guide](Web/README.md) |
| Pairing, revocation, WebSockets, durable receipts | [Elixir connection service](Web/ConnectionService) |
| Private draft screenshots and layout checks | [Preview worker](Web/preview-worker/README.md) |
| Native display relay server | [DisplayRelay](DisplayRelay/README.md) |
| Rust CLI and computer running Chrome | [CLI](LocalConnector/cli/README.md) and [host](LocalConnector/host/README.md) |
| Android receiver and LAN Cast transport | [Android](LocalConnector/android-receiver/README.md) and [Cast sink](LocalConnector/cast-sink/README.md) |
| Installers, plugins, and brand assets | [Distribution](Distribution/README.md) and [Design](Design/canvas/README.md) |
| Run your own server | [Self-hosting with Docker Compose](self-host/README.md) |

The browser can render locally or stream a tab from an approved computer.
Native receivers decode the stream while the selected computer runs Chrome.
See [rendering and streaming](docs/rendering.md) for setup and limitations.
The core provides a programmable screen. Keep prebuilt interfaces in optional
extensions. See [component recipes](docs/component-recipes.md) for examples.

## Contributing

Start with the [contributor guide](CONTRIBUTING.md) for a first change, tests
by area, and pull request instructions. Please report security issues
[privately](SECURITY.md).

Canvas originated in Nova. Some command names, package IDs, storage keys and
wire protocols still use `nova` for compatibility. This repository contains
the Canvas codebase, separate from the older Swift applications.

## License

[MIT](LICENSE) © 2026 ArdaBot. See [third-party notices](THIRD_PARTY_NOTICES.md)
for included fonts, libraries, and certificates.
