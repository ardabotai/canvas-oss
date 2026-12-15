import { describe, it, expect, afterEach } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import {
  renderRelay,
  createRateWindow,
  canForward,
  isPermittedMessage,
  PairRegistry,
  HOST_MESSAGE_TYPES,
  SCREEN_MESSAGE_TYPES,
} from "../control/render-relay.mjs";
import {
  DEFAULT_RELAY_LIMITS,
  resolveRelayLimits,
  type RelayLimits,
} from "../control/render-relay-config.mjs";

const OWNER = "test-owner";
const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

type Verifier = { resumeOwner: (owner: string) => Promise<{ ok: boolean }> };
const allowOwners = (
  ...owners: string[]
): Verifier & { revoke(o: string): void } => {
  const valid = new Set(owners);
  return {
    resumeOwner: async (owner) => ({ ok: valid.has(owner) }),
    revoke: (owner) => void valid.delete(owner),
  };
};

async function setup(
  limits: Partial<RelayLimits> = {},
  service: Verifier = allowOwners(OWNER),
) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => server.close());
  const port = (server.address() as { port: number }).port;
  const origin = "http://127.0.0.1:" + port;
  const url = "ws://127.0.0.1:" + port + "/render-socket";
  server.on("upgrade", renderRelay(origin, { service, limits }));
  const open = (options: { origin?: string; autoPong?: boolean } = {}) => {
    const socket = new WebSocket(url, { origin, ...options });
    cleanup.push(() => socket.terminate());
    return socket;
  };
  const connect = async (options?: { autoPong?: boolean }) => {
    const socket = open(options);
    await once(socket, "open");
    return socket;
  };
  return { connect, open, origin };
}

const read = async (socket: WebSocket) =>
  JSON.parse((await once(socket, "message"))[0].toString());
const send = (socket: WebSocket, data: object) =>
  socket.send(JSON.stringify(data));
const closed = (...sockets: WebSocket[]) =>
  Promise.all(sockets.map((s) => once(s, "close")));

/** Drive a screen and host through invite, PIN and approval. */
async function approvedPair(connect: () => Promise<WebSocket>) {
  const screen = await connect(),
    host = await connect();
  send(screen, { role: "screen", owner: OWNER });
  const { key } = await read(screen);
  const confirm = read(screen);
  send(host, { role: "host", key });
  const { pin } = await read(host);
  expect(await confirm).toEqual({ type: "confirm" });
  const approved = Promise.all([read(screen), read(host)]);
  send(screen, { pin });
  expect((await approved).map((m) => m.type)).toEqual(["approved", "approved"]);
  return { screen, host, key };
}

describe("render relay: pairing", () => {
  it("rejects an invalid owner and expires an unused link", async () => {
    const { connect } = await setup({ inviteTtlMs: 80 });
    const invalid = await connect();
    send(invalid, { role: "screen", owner: "wrong" });
    await once(invalid, "close");
    const screen = await connect();
    send(screen, { role: "screen", owner: OWNER });
    const { key } = await read(screen);
    await once(screen, "close");
    const host = await connect();
    send(host, { role: "host", key });
    await once(host, "close");
  });

  it("requires confirmation before sharing and closes both ends on a PIN mismatch", async () => {
    const { connect } = await setup();
    const screen = await connect(),
      host = await connect();
    send(screen, { role: "screen", owner: OWNER });
    const { key } = await read(screen);
    const confirm = read(screen);
    send(host, { role: "host", key });
    expect(await confirm).toEqual({ type: "confirm" });
    const both = closed(host, screen);
    send(screen, { pin: "000000" });
    await both;
  });

  it("issues a six-digit PIN and an unguessable single-use key", async () => {
    const { connect } = await setup();
    const screen = await connect(),
      host = await connect();
    send(screen, { role: "screen", owner: OWNER });
    const { key } = await read(screen);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    send(host, { role: "host", key });
    const { type, pin } = await read(host);
    expect(type).toBe("verify");
    expect(pin).toMatch(/^[1-9]\d{5}$/);
  });

  it("closes the pair when the host tries to approve its own PIN", async () => {
    const { connect } = await setup();
    const screen = await connect(),
      host = await connect();
    send(screen, { role: "screen", owner: OWNER });
    const { key } = await read(screen);
    send(host, { role: "host", key });
    const { pin } = await read(host);
    const both = closed(host, screen);
    send(host, { pin });
    await both;
  });

  it("closes the pair on a binary approval message", async () => {
    const { connect } = await setup();
    const screen = await connect(),
      host = await connect();
    send(screen, { role: "screen", owner: OWNER });
    const { key } = await read(screen);
    send(host, { role: "host", key });
    const { pin } = await read(host);
    const both = closed(host, screen);
    screen.send(Buffer.from(JSON.stringify({ pin })));
    await both;
  });

  it("rejects a screen that speaks before a host has joined", async () => {
    const { connect } = await setup();
    const screen = await connect();
    send(screen, { role: "screen", owner: OWNER });
    await read(screen);
    const done = once(screen, "close");
    send(screen, { pin: "123456" });
    await done;
  });

  it.each([
    [
      "binary hello",
      (s: WebSocket) => s.send(Buffer.from('{"role":"screen"}')),
    ],
    [
      "oversized hello",
      (s: WebSocket) =>
        send(s, { role: "screen", owner: OWNER, pad: "x".repeat(600) }),
    ],
    ["malformed JSON", (s: WebSocket) => s.send("{not json")],
    ["JSON that is not an object", (s: WebSocket) => s.send("42")],
    ["unknown role", (s: WebSocket) => send(s, { role: "admin" })],
    ["screen without owner", (s: WebSocket) => send(s, { role: "screen" })],
    [
      "host with unknown key",
      (s: WebSocket) => send(s, { role: "host", key: "nope" }),
    ],
    [
      "host with non-string key",
      (s: WebSocket) => send(s, { role: "host", key: 1 }),
    ],
  ])("terminates on %s", async (_, act) => {
    const { connect } = await setup();
    const socket = await connect();
    const done = once(socket, "close");
    act(socket);
    await done;
  });

  it("terminates a socket that never identifies itself", async () => {
    const { connect } = await setup({ helloTimeoutMs: 50 });
    const socket = await connect();
    await once(socket, "close");
  });

  it("terminates when owner verification throws", async () => {
    const { connect } = await setup(
      {},
      {
        resumeOwner: async () => {
          throw new Error("connection service down");
        },
      },
    );
    const screen = await connect();
    const done = once(screen, "close");
    send(screen, { role: "screen", owner: OWNER });
    await done;
  });

  it("allows one screen per owner and frees the owner once that screen leaves", async () => {
    const { connect } = await setup();
    const first = await connect();
    send(first, { role: "screen", owner: OWNER });
    await read(first);
    const second = await connect();
    send(second, { role: "screen", owner: OWNER });
    await once(second, "close");
    first.close();
    await once(first, "close");
    const third = await connect();
    send(third, { role: "screen", owner: OWNER });
    expect((await read(third)).type).toBe("invite");
  });

  it("rejects the second of two screens racing on the same owner", async () => {
    const releases: Array<() => void> = [];
    const { connect } = await setup(
      {},
      {
        resumeOwner: () =>
          new Promise((resolve) => releases.push(() => resolve({ ok: true }))),
      },
    );
    const a = await connect(),
      b = await connect();
    send(a, { role: "screen", owner: OWNER });
    send(b, { role: "screen", owner: OWNER });
    await expect.poll(() => releases.length).toBe(2);
    const outcomes = Promise.all(
      [a, b].map(
        (socket) =>
          new Promise<string>((resolve) => {
            socket.once("message", () => resolve("invite"));
            socket.once("close", () => resolve("closed"));
          }),
      ),
    );
    releases.forEach((release) => release());
    expect((await outcomes).sort()).toEqual(["closed", "invite"]);
  });
});

describe("render relay: streaming", () => {
  it("allows one host only, forwards video and rejects control messages from a host", async () => {
    const { connect } = await setup();
    const screen = await connect(),
      host = await connect(),
      replay = await connect();
    send(screen, { role: "screen", owner: OWNER });
    const { key } = await read(screen);
    const confirm = read(screen);
    send(host, { role: "host", key });
    const { pin } = await read(host);
    await confirm;
    send(replay, { role: "host", key });
    await once(replay, "close");
    const approved = Promise.all([read(screen), read(host)]);
    send(screen, { pin });
    expect((await approved).map((m) => m.type)).toEqual([
      "approved",
      "approved",
    ]);
    host.send(Buffer.from("video"));
    const [chunk, binary] = await once(screen, "message");
    expect(binary).toBe(true);
    expect(chunk.toString()).toBe("video");
    const both = closed(host, screen);
    send(host, { type: "script", script: "invalid direction" });
    await both;
  });

  it("forwards permitted screen commands to the host", async () => {
    const { connect } = await setup();
    const { screen, host } = await approvedPair(connect);
    send(screen, { type: "render", source: "<main/>" });
    expect(await read(host)).toEqual({ type: "render", source: "<main/>" });
  });

  it.each([
    ["binary from the screen", (s: WebSocket) => s.send(Buffer.from("video"))],
    [
      "a host-only type from the screen",
      (s: WebSocket) => send(s, { type: "paint" }),
    ],
    [
      "an untyped message from the screen",
      (s: WebSocket) => send(s, { hello: 1 }),
    ],
  ])("closes both ends on %s", async (_, act) => {
    const { connect } = await setup();
    const { screen, host } = await approvedPair(connect);
    const both = closed(host, screen);
    act(screen);
    await both;
  });

  it("closes the screen when the host disconnects, and vice versa", async () => {
    const { connect } = await setup();
    const first = await approvedPair(connect);
    const screenGone = once(first.screen, "close");
    first.host.close();
    await screenGone;
    const second = await approvedPair(connect);
    const hostGone = once(second.host, "close");
    second.screen.close();
    await hostGone;
  });
});

describe("render relay: limits", () => {
  it("refuses upgrades from another origin", async () => {
    const { open } = await setup();
    const socket = open({ origin: "https://evil.example" });
    await once(socket, "close").catch(() => undefined);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  it("refuses upgrades beyond maxClients", async () => {
    const { connect, open } = await setup({ maxClients: 2 });
    await connect();
    await connect();
    const third = open();
    const error = new Promise((resolve) => third.once("error", resolve));
    await error;
    expect(third.readyState).toBe(WebSocket.CLOSED);
  });

  it("closes both ends when a frame exceeds maxPayloadBytes", async () => {
    const { connect } = await setup({
      maxPayloadBytes: 1024,
      maxHelloBytes: 512,
    });
    const { screen, host } = await approvedPair(connect);
    const both = closed(host, screen);
    host.send(Buffer.alloc(2048));
    await both;
  });

  it("closes both ends when a socket exceeds its per-window message budget", async () => {
    const { connect } = await setup({
      rateWindowMessages: 3,
      rateWindowMs: 60000,
    });
    // host: hello (1) + ready (2) + ready (3) + ready (4: over budget)
    const { screen, host } = await approvedPair(connect);
    const both = closed(host, screen);
    for (let i = 0; i < 3; i++) send(host, { type: "ready" });
    await both;
  });

  it("closes both ends when a socket exceeds its per-window byte budget", async () => {
    const { connect } = await setup({
      rateWindowBytes: 4096,
      rateWindowMs: 60000,
    });
    const { screen, host } = await approvedPair(connect);
    const both = closed(host, screen);
    host.send(Buffer.alloc(3000));
    host.send(Buffer.alloc(3000));
    await both;
  });

  it("terminates a socket that stops answering heartbeats", async () => {
    const { connect } = await setup({ heartbeatIntervalMs: 40 });
    const silent = await connect({ autoPong: false });
    send(silent, { role: "screen", owner: OWNER });
    await once(silent, "close");
  });

  it("ends a live pair within one heartbeat after the owner is revoked", async () => {
    const service = allowOwners(OWNER);
    const { connect } = await setup({ heartbeatIntervalMs: 40 }, service);
    const { screen, host } = await approvedPair(connect);
    const both = closed(host, screen);
    service.revoke(OWNER);
    await both;
  });
});

describe("relay policy units", () => {
  it("admits traffic until either budget is exceeded, then resets per window", () => {
    let t = 0;
    const rate = createRateWindow(
      { rateWindowMs: 1000, rateWindowBytes: 10, rateWindowMessages: 3 },
      () => t,
    );
    expect(rate.admit(4)).toBe(true);
    expect(rate.admit(6)).toBe(true);
    expect(rate.admit(1)).toBe(false); // 11 bytes
    t = 1000;
    expect(rate.admit(1)).toBe(true);
    expect(rate.admit(1)).toBe(true);
    expect(rate.admit(1)).toBe(true);
    expect(rate.admit(1)).toBe(false); // 4 messages
  });

  it("forwards only to an open, uncongested peer", () => {
    expect(canForward(undefined, 10)).toBe(false);
    expect(
      canForward({ readyState: WebSocket.OPEN, bufferedAmount: 10 }, 10),
    ).toBe(true);
    expect(
      canForward({ readyState: WebSocket.OPEN, bufferedAmount: 11 }, 10),
    ).toBe(false);
    expect(
      canForward({ readyState: WebSocket.CLOSING, bufferedAmount: 0 }, 10),
    ).toBe(false);
  });

  it("enforces message direction", () => {
    const json = (type: string) => Buffer.from(JSON.stringify({ type }));
    for (const type of HOST_MESSAGE_TYPES) {
      expect(isPermittedMessage("host", false, json(type))).toBe(true);
      expect(isPermittedMessage("screen", false, json(type))).toBe(false);
    }
    for (const type of SCREEN_MESSAGE_TYPES) {
      expect(isPermittedMessage("screen", false, json(type))).toBe(true);
      expect(isPermittedMessage("host", false, json(type))).toBe(false);
    }
    expect(isPermittedMessage("host", true, Buffer.from("x"))).toBe(true);
    expect(isPermittedMessage("screen", true, Buffer.from("x"))).toBe(false);
    expect(isPermittedMessage("host", false, Buffer.from("{bad"))).toBe(false);
    expect(isPermittedMessage("host", false, Buffer.from('{"type":1}'))).toBe(
      false,
    );
  });

  it("redeems invites once and releases owners", () => {
    const registry = new PairRegistry();
    const deadline = setTimeout(() => {}, 0);
    const pair = registry.open("o", {} as WebSocket, deadline);
    expect(registry.hasOwner("o")).toBe(true);
    expect(() => registry.open("o", {} as WebSocket, deadline)).toThrow();
    expect(registry.redeem(pair.key)).toBe(pair);
    expect(registry.redeem(pair.key)).toBeUndefined();
    expect(registry.redeem(42)).toBeUndefined();
    registry.release(pair);
    expect(registry.hasOwner("o")).toBe(false);
    expect(registry.size).toBe(0);
  });
});

describe("resolveRelayLimits", () => {
  it("returns frozen defaults when no overrides are given", () => {
    const limits = resolveRelayLimits();
    expect(limits).toEqual(DEFAULT_RELAY_LIMITS);
    expect(Object.isFrozen(limits)).toBe(true);
  });

  it("applies overrides and ignores undefined values", () => {
    expect(
      resolveRelayLimits({ maxClients: 8, helloTimeoutMs: undefined }),
    ).toEqual({
      ...DEFAULT_RELAY_LIMITS,
      maxClients: 8,
    });
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, "8" as unknown as number])(
    "rejects %s",
    (value) => {
      expect(() => resolveRelayLimits({ maxClients: value })).toThrow(
        RangeError,
      );
    },
  );

  it("rejects unknown keys and inconsistent sizes", () => {
    expect(() =>
      resolveRelayLimits({ maxClient: 1 } as unknown as Partial<RelayLimits>),
    ).toThrow(TypeError);
    expect(() =>
      resolveRelayLimits({ maxPayloadBytes: 100, maxHelloBytes: 200 }),
    ).toThrow(RangeError);
  });
});
