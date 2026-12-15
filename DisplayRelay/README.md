# Canvas display relay

The relay is a Node.js server for native displays. The [Android receiver](../LocalConnector/android-receiver/README.md)
registers with it. The [CLI](../LocalConnector/cli/README.md) on the selected
computer connects using the display's pairing link. The computer runs Chrome
and encodes the media. The relay forwards commands and the stream. The
receiver decodes the video and audio.

The browser client's pairing API uses the [Web server](../Web/README.md)
and Elixir connection service. Browser pairing codes and native display
codes are separate. For a complete installation see [self-hosting](../self-host/README.md).

## Run the relay alone

Use Node 24. From the repository root on a POSIX shell, run the following.
The server uses built-in Node modules.

```sh
HOST=127.0.0.1 PORT=3050 \
  NOVA_PUBLIC_ORIGIN=http://127.0.0.1:3050 \
  NOVA_DISPLAY_STATE_DIR="$PWD/DisplayRelay/.state" \
  node DisplayRelay/server.mjs
```

In a second terminal, run `curl -fsS http://127.0.0.1:3050/display/healthz`.
Expect `{"ok":true,"protocol":1}`. Press Ctrl+C to stop. Keep the ignored
state directory private. The device database and master key need to stay
together across restarts.

```sh
node --test DisplayRelay/private-control.test.mjs DisplayRelay/test/*.test.mjs
```

## Source map

- [server.mjs](server.mjs) handles registration, pairing, command delivery and health.
- [forwarding.mjs](forwarding.mjs) forwards bounded media streams.
- [rtc.mjs](rtc.mjs) and [ice.mjs](ice.mjs) provide optional WebRTC signaling.
- [private-control-bridge.mjs](private-control-bridge.mjs) handles direct browser control.
- [SKILL.md](SKILL.md) describes the hosted native client workflow.
- [Relay performance](../docs/relay-performance.md) documents synthetic tests and limits.
