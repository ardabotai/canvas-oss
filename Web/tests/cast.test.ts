import { expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { castTickets } from "../control/cast-tickets.ts";
import { mountControl } from "../control/service.mjs";
import {
  desktopChrome,
  readTVState,
  decodeCastMessage,
  deliverCastMessage,
  listedCastSender,
  pairingFromOwnerSession,
  publishedOwnerPairing,
  castHelloMessages,
  castMessageHasCredentials,
  createCastAuthorizeSession,
  takeCastAuthorizeRequestID,
  watchCastAuthorize,
  CAST_BROADCAST_SENDER,
  CAST_NAMESPACE,
  CAST_RECEIVER_URL,
} from "../lib/cast";
import {
  CAST_RECEIVER_BOOT,
  CAST_RECEIVER_HEAD,
  CAST_RECEIVER_START,
} from "../lib/cast-receiver-boot";
import {
  CAST_RECEIVER_CACHE_CONTROL,
  CAST_RECEIVER_PAGE,
  castReceiverBootOrder,
  decodeCastReceiverBody,
  injectCastReceiverBoot,
} from "../cast-receiver-html.mjs";

it("requires desktop Google Chrome, rejecting mobile, iPad desktop mode and other Chromium browsers", () => {
  const nav = {
    userAgent: "Mozilla Chrome/140.0 Safari/537.36",
    vendor: "Google Inc.",
    platform: "MacIntel",
    maxTouchPoints: 0,
  };
  expect(desktopChrome(nav)).toBe(true);
  for (const userAgent of [
    "Firefox/130",
    "Version/18 Safari/605",
    "Chrome/140 Edg/140",
    "Chrome/140 OPR/70",
    "Chrome/140 Android",
    "CriOS/140 iPhone",
    "Chrome/140 Mobile",
  ])
    expect(desktopChrome({ ...nav, userAgent })).toBe(false);
  expect(desktopChrome({ ...nav, maxTouchPoints: 5 })).toBe(false);
  expect(desktopChrome({ ...nav, brave: {} })).toBe(false);
  expect(
    desktopChrome({
      ...nav,
      userAgentData: { mobile: false, brands: [{ brand: "Chromium" }] },
    }),
  ).toBe(false);
  expect(
    desktopChrome({
      ...nav,
      userAgentData: { mobile: false, brands: [{ brand: "Google Chrome" }] },
    }),
  ).toBe(true);
});
it("decodes CAF JSON objects and string namespace payloads", () => {
  expect(decodeCastMessage({ type: "hello" })).toEqual({ type: "hello" });
  expect(decodeCastMessage('{"type":"hello"}')).toEqual({ type: "hello" });
  expect(decodeCastMessage("not-json")).toBeNull();
  expect(decodeCastMessage(null)).toBeNull();
  expect(decodeCastMessage(3)).toBeNull();
});
it("constructs pairing from owner HTTP but publishes only after the owner socket is ready", () => {
  const pairing = pairingFromOwnerSession({
    origin: "https://nova.test",
    code: "a".repeat(32),
    expiresAt: 1,
  });
  expect(pairing).toEqual({
    link: `https://nova.test/agent#${"a".repeat(32)}`,
    expiresAt: 1,
  });
  expect(publishedOwnerPairing(pairing, false)).toBeNull();
  expect(publishedOwnerPairing(pairing, true)).toEqual(pairing);
  expect(
    pairingFromOwnerSession({
      claimed: true,
      origin: "https://nova.test",
      code: "a".repeat(32),
      expiresAt: 1,
    }),
  ).toBeNull();
});
function cafReceiver(
  senders: { id?: string }[] = [],
  options: { rejectUnlisted?: boolean } = {},
) {
  const sent: Array<{ id: string | undefined; message: unknown }> = [];
  const unicast: Array<{ id: string; message: unknown }> = [];
  return {
    sent,
    unicast,
    context: {
      getSenders: () => senders,
      sendCustomMessage(
        _ns: string,
        senderID: string | undefined,
        message: unknown,
      ) {
        if (
          senderID &&
          senderID !== CAST_BROADCAST_SENDER &&
          !listedCastSender(senders, senderID)
        ) {
          if (options.rejectUnlisted) throw new Error("Invalid sender ID");
        }
        sent.push({ id: senderID, message });
      },
      sendUnicast(_ns: string, senderID: string, message: unknown) {
        unicast.push({ id: senderID, message });
        sent.push({ id: senderID, message });
      },
    },
  };
}

it("targets unlisted CLI senders and never broadcasts pairing credentials", () => {
  expect(listedCastSender(["sender-0"], "sender-0")).toBe(true);
  expect(listedCastSender([{ id: "chrome" }], "sender-0")).toBe(false);
  expect(
    castMessageHasCredentials({
      type: "authorize",
      requestID: "r",
    }),
  ).toBe(false);
  expect(
    castMessageHasCredentials({
      type: "state",
      pair: { link: "https://nova.test/agent#x" },
      status: "Connecting",
    }),
  ).toBe(true);
  expect(
    castMessageHasCredentials({
      type: "authorized",
      ticket: "t".repeat(43),
    }),
  ).toBe(true);
  expect(
    castMessageHasCredentials({
      type: "state",
      pair: null,
      status: "Connecting",
    }),
  ).toBe(false);
  const connecting = {
    type: "state" as const,
    pair: null,
    status: "Connecting",
  };
  expect(castHelloMessages("r", connecting)).toEqual([
    { type: "authorize", requestID: "r" },
    connecting,
  ]);
  expect(castHelloMessages(undefined, connecting)).toEqual([connecting]);
  const sent: Array<{ id: string | undefined; message: unknown }> = [];
  const context = {
    getSenders: () => [] as { id?: string }[],
    sendCustomMessage(
      _ns: string,
      senderID: string | undefined,
      message: unknown,
    ) {
      sent.push({ id: senderID, message });
    },
  };
  const authorize = { type: "authorize", requestID: "r" };
  expect(
    deliverCastMessage(context, CAST_NAMESPACE, "sender-0", authorize),
  ).toBe(true);
  expect(sent).toEqual([
    { id: "sender-0", message: authorize },
    { id: CAST_BROADCAST_SENDER, message: authorize },
  ]);
  sent.length = 0;
  const pair = {
    type: "state",
    pair: { link: "https://nova.test/agent#x" },
    status: "Connecting",
  };
  expect(deliverCastMessage(context, CAST_NAMESPACE, "sender-0", pair)).toBe(
    true,
  );
  expect(sent).toEqual([{ id: "sender-0", message: pair }]);
  sent.length = 0;
  expect(deliverCastMessage(context, CAST_NAMESPACE, undefined, pair)).toBe(
    false,
  );
  expect(sent).toEqual([]);
  sent.length = 0;
  deliverCastMessage(context, CAST_NAMESPACE, "sender-0", connecting);
  expect(sent).toEqual([
    { id: "sender-0", message: connecting },
    { id: CAST_BROADCAST_SENDER, message: connecting },
  ]);
  sent.length = 0;
  context.getSenders = () => [{ id: "sender-0" }];
  deliverCastMessage(context, CAST_NAMESPACE, "sender-0", pair);
  expect(sent).toEqual([{ id: "sender-0", message: pair }]);
  sent.length = 0;
  context.getSenders = () => [{ id: "chrome" }];
  deliverCastMessage(context, CAST_NAMESPACE, "sender-0", pair);
  expect(sent).toEqual([{ id: "sender-0", message: pair }]);
});

it("asks the unlisted CLI for a ticket when CAF rejects unknown sender IDs", () => {
  const authorize = { type: "authorize", requestID: "r" };
  const pair = {
    type: "state",
    pair: { link: "https://nova.test/agent#x" },
    status: "Connecting",
  };
  const ticket = {
    type: "authorized",
    requestID: "r",
    ticket: "t".repeat(43),
  };
  const ultra = cafReceiver([], { rejectUnlisted: true });
  expect(
    deliverCastMessage(ultra.context, CAST_NAMESPACE, "sender-0", authorize),
  ).toBe(true);
  expect(ultra.sent).toEqual([
    { id: "sender-0", message: authorize },
    { id: CAST_BROADCAST_SENDER, message: authorize },
  ]);
  expect(ultra.unicast).toEqual([{ id: "sender-0", message: authorize }]);
  ultra.sent.length = 0;
  ultra.unicast.length = 0;
  expect(
    deliverCastMessage(ultra.context, CAST_NAMESPACE, "sender-0", pair),
  ).toBe(true);
  expect(ultra.sent).toEqual([{ id: "sender-0", message: pair }]);
  expect(ultra.unicast).toEqual([{ id: "sender-0", message: pair }]);
  expect(
    ultra.sent.some(
      (item) => item.id === CAST_BROADCAST_SENDER || item.id === undefined,
    ),
  ).toBe(false);
  ultra.sent.length = 0;
  ultra.unicast.length = 0;
  expect(
    deliverCastMessage(ultra.context, CAST_NAMESPACE, "sender-0", ticket),
  ).toBe(true);
  expect(ultra.sent).toEqual([{ id: "sender-0", message: ticket }]);
  expect(ultra.unicast).toEqual([{ id: "sender-0", message: ticket }]);

  const peers = cafReceiver([{ id: "chrome" }], { rejectUnlisted: true });
  expect(
    deliverCastMessage(peers.context, CAST_NAMESPACE, "sender-0", authorize),
  ).toBe(true);
  expect(peers.sent).toEqual([
    { id: "sender-0", message: authorize },
    { id: CAST_BROADCAST_SENDER, message: authorize },
  ]);
  peers.sent.length = 0;
  peers.unicast.length = 0;
  expect(
    deliverCastMessage(peers.context, CAST_NAMESPACE, "sender-0", pair),
  ).toBe(true);
  expect(peers.sent).toEqual([{ id: "sender-0", message: pair }]);
  expect(peers.unicast).toEqual([{ id: "sender-0", message: pair }]);
  expect(
    peers.sent.some(
      (item) => item.id === "chrome" || item.id === CAST_BROADCAST_SENDER,
    ),
  ).toBe(false);
  peers.sent.length = 0;
  expect(
    deliverCastMessage(peers.context, CAST_NAMESPACE, undefined, pair),
  ).toBe(false);
  expect(peers.sent).toEqual([]);

  const listed = cafReceiver([{ id: "sender-0" }], { rejectUnlisted: true });
  expect(
    deliverCastMessage(listed.context, CAST_NAMESPACE, "sender-0", pair),
  ).toBe(true);
  expect(listed.sent).toEqual([{ id: "sender-0", message: pair }]);
  expect(listed.unicast).toEqual([]);
});

it("does not broadcast pair when CAF rejects unicast and no private hook exists", () => {
  const sent: Array<{ id: string | undefined; message: unknown }> = [];
  const pair = {
    type: "state",
    pair: { link: "https://nova.test/agent#x" },
    status: "Connecting",
  };
  const context = {
    getSenders: () => [] as { id?: string }[],
    sendCustomMessage(
      _ns: string,
      senderID: string | undefined,
      message: unknown,
    ) {
      if (senderID && senderID !== CAST_BROADCAST_SENDER)
        throw new Error("Invalid sender ID");
      sent.push({ id: senderID, message });
    },
  };
  expect(deliverCastMessage(context, CAST_NAMESPACE, "sender-0", pair)).toBe(
    false,
  );
  expect(sent).toEqual([]);
  const queued = {
    type: "state" as const,
    pair: { ...pair.pair, expiresAt: 1 },
    status: "Connecting",
  };
  expect(castHelloMessages("r", queued)).toEqual([
    { type: "authorize", requestID: "r" },
    queued,
  ]);
});

it("reuses a pre-hydration authorized ticket without a second authorize", async () => {
  const boot = "00000000-0000-4000-8000-00000000000a";
  const minted = [
    "00000000-0000-4000-8000-00000000000b",
    "00000000-0000-4000-8000-00000000000c",
  ];
  const store: { authorizeRequestID?: string } = {
    authorizeRequestID: boot,
  };
  const sent: string[] = [];
  const auth = createCastAuthorizeSession({
    sendAuthorize: (requestID) => sent.push(requestID),
    requestID: () =>
      takeCastAuthorizeRequestID(store, () => {
        const id = minted.shift();
        if (!id) throw new Error("mint exhausted");
        return id;
      }),
    timeoutMs: 1000,
  });
  const requestID = auth.ensure();
  expect(requestID).toBe(boot);
  expect(store.authorizeRequestID).toBeUndefined();
  expect(sent).toEqual([requestID]);
  const ticket = "t".repeat(43);
  expect(auth.accept(requestID, ticket)).toBe(true);
  sent.length = 0;
  await expect(auth.request()).resolves.toBe(ticket);
  expect(sent).toEqual([]);
  expect(auth.consume()).toBe(ticket);
  expect(auth.ensure()).toBe("00000000-0000-4000-8000-00000000000b");
  expect(store.authorizeRequestID).toBeUndefined();
  sent.length = 0;
  const again = auth.request();
  expect(sent).toEqual([]);
  expect(auth.accept(boot, ticket)).toBe(false);
  expect(
    auth.accept("00000000-0000-4000-8000-00000000000b", "u".repeat(43)),
  ).toBe(true);
  await expect(again).resolves.toBe("u".repeat(43));
  sent.length = 0;
  const third = auth.request();
  expect(sent).toEqual(["00000000-0000-4000-8000-00000000000c"]);
  expect(store.authorizeRequestID).toBeUndefined();
  expect(
    auth.accept("00000000-0000-4000-8000-00000000000b", "u".repeat(43)),
  ).toBe(false);
  expect(auth.accept(sent[0], "v".repeat(43))).toBe(true);
  await expect(third).resolves.toBe("v".repeat(43));
});

it("does not write a reusable authorize request ID back onto the boot slot", () => {
  const store: { authorizeRequestID?: string } = {
    authorizeRequestID: "00000000-0000-4000-8000-00000000000a",
  };
  const sticky = "00000000-0000-4000-8000-00000000000b";
  let minted = 0;
  const mint = () => {
    minted += 1;
    return sticky;
  };
  expect(takeCastAuthorizeRequestID(store, mint)).toBe(
    "00000000-0000-4000-8000-00000000000a",
  );
  expect(minted).toBe(0);
  expect(store.authorizeRequestID).toBeUndefined();
  expect(takeCastAuthorizeRequestID(store, mint)).toBe(sticky);
  expect(minted).toBe(1);
  expect(store.authorizeRequestID).toBeUndefined();
  expect(takeCastAuthorizeRequestID(store, mint)).toBe(sticky);
  expect(minted).toBe(2);
  expect(store.authorizeRequestID).toBeUndefined();
});

it("timeout and abort do not leave unhandled rejections", async () => {
  const leaked: unknown[] = [];
  const onUnhandled = (reason: unknown) => leaked.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const timed = createCastAuthorizeSession({
      sendAuthorize: () => {},
      requestID: () => "00000000-0000-4000-8000-000000000003",
      timeoutMs: 20,
    });
    timed.ensure();
    await expect(timed.request()).rejects.toThrow(/Keep Canvas open/);
    const aborted = createCastAuthorizeSession({
      sendAuthorize: () => {},
      requestID: () => "00000000-0000-4000-8000-000000000004",
      timeoutMs: 5000,
    });
    const controller = new AbortController();
    const pending = aborted.request(controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/Keep Canvas open/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(leaked).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

it("abort during the paint-delay window does not leave an unhandled rejection", async () => {
  const leaked: unknown[] = [];
  const onUnhandled = (reason: unknown) => leaked.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const auth = createCastAuthorizeSession({
      sendAuthorize: () => {},
      requestID: () => "00000000-0000-4000-8000-00000000000d",
      timeoutMs: 5000,
    });
    const controller = new AbortController();
    const ticketPromise = watchCastAuthorize(auth.request(controller.signal));
    const paint = new Promise((resolve) => setTimeout(resolve, 15));
    controller.abort();
    await paint;
    await expect(ticketPromise).rejects.toThrow(/Keep Canvas open/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(leaked).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
it("accepts only bounded same-origin TV pairing messages", () => {
  const state = {
    type: "state",
    status: "Connecting",
    pair: {
      link: `https://nova.test/agent#${"a".repeat(32)}`,
      expiresAt: Date.now() + 10000,
    },
  };
  expect(readTVState(state, "https://nova.test")).toEqual(state);
  for (const link of [
    "javascript:alert(1)",
    "https://evil.test/agent#abc",
    "https://nova.test/agent?secret=x#" + "a".repeat(32),
    "https://nova.test/control/owner",
  ])
    expect(
      readTVState(
        { ...state, pair: { ...state.pair, link } },
        "https://nova.test",
      ),
    ).toBeNull();
});
it("launch tickets expire, are single-use and bound memory", () => {
  let time = 0;
  const store = castTickets({ now: () => time, ttl: 100, capacity: 1 });
  const ticket = store.issue();
  expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(() => store.issue()).toThrow();
  expect(store.consume("wrong")).toBe(false);
  expect(store.consume(ticket)).toBe(true);
  expect(store.consume(ticket)).toBe(false);
  const expired = store.issue();
  time = 100;
  expect(store.consume(expired)).toBe(false);
  expect(store.issue()).toBeTruthy();
});
it("HTTP Cast admission requires browser proof and origin; one ticket permits one new owner only", async () => {
  const service = {
    create: vi.fn(async () => ({ ownerToken: "private-owner" })),
  };
  const verification = {
    siteKey: "public",
    verify: vi.fn(async (req: any) => {
      if (req.headers["x-nova-browser-token"] !== "verified")
        throw Object.assign(Error(), { code: "forbidden" });
    }),
  };
  const server = createServer((req, res) => void control.handle(req, res));
  const origin = "https://nova.test";
  const control = mountControl(server, {
    origin,
    service: service as any,
    verification,
    castAppID: "1234ABCD",
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(url + path, {
      method: "POST",
      headers: { Origin: origin, ...headers },
    });
  try {
    expect((await post("/control/cast-ticket")).status).toBe(403);
    expect(
      (
        await post("/control/cast-ticket", {
          Origin: "https://evil.test",
          "X-Nova-Browser-Token": "verified",
        })
      ).status,
    ).toBe(403);
    const minted = await post("/control/cast-ticket", {
      "X-Nova-Browser-Token": "verified",
    });
    expect(minted.headers.get("cache-control")).toBe("no-store");
    const { ticket } = await minted.json();
    const pair = await Promise.all([
      post("/control/owner", { "X-Nova-Cast-Ticket": ticket }),
      post("/control/owner", { "X-Nova-Cast-Ticket": ticket }),
    ]);
    expect(pair.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(service.create).toHaveBeenCalledWith(undefined);
    const another = await (
      await post("/control/cast-ticket", { "X-Nova-Browser-Token": "verified" })
    ).json();
    expect(
      (
        await post("/control/owner", {
          "X-Nova-Cast-Ticket": another.ticket,
          Authorization: `Bearer ${"o".repeat(32)}`,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post("/control/owner", {
          "X-Nova-Cast-Ticket": "bad",
          "X-Nova-Browser-Token": "verified",
        })
      ).status,
    ).toBe(403);
    expect(service.create).toHaveBeenCalledTimes(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

it("local launch needs no login and admits only one fresh canvas, never existing-screen authority", async () => {
  const service = {
    create: vi.fn(async () => ({ ownerToken: "new-owner" })),
    invoke: vi.fn(async () => ({
      ok: false,
      error: { code: "unauthorized", message: "Screen grant required." },
    })),
  };
  const verification = {
    siteKey: "public",
    verify: vi.fn(async () => {
      throw Object.assign(Error(), { code: "forbidden" });
    }),
  };
  const origin = "https://nova.test";
  const server = createServer((req, res) => void control.handle(req, res));
  const control = mountControl(server, {
    origin,
    service: service as any,
    verification,
    castAppID: "1234ABCD",
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: "{}",
    });
  try {
    expect(
      (
        await post("/control/local/launch-ticket", {
          Origin: "https://evil.test",
        })
      ).status,
    ).toBe(403);
    const response = await post("/control/local/launch-ticket");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const ticket = await response.json();
    expect(ticket.appID).toBe("1234ABCD");
    expect(ticket.ticket).toHaveLength(43);
    expect(verification.verify).not.toHaveBeenCalled();
    expect(
      (
        await post("/control/get_canvas", {
          Authorization: `Bearer ${ticket.ticket}`,
        })
      ).status,
    ).toBe(401);
    const headers = { Origin: origin, "X-Nova-Cast-Ticket": ticket.ticket };
    expect(
      (
        await post("/control/owner", {
          ...headers,
          Authorization: `Bearer ${"o".repeat(32)}`,
        })
      ).status,
    ).toBe(403);
    expect(service.create).not.toHaveBeenCalled();
    const fresh = await (await post("/control/local/launch-ticket")).json();
    expect(
      (
        await post("/control/owner", {
          Origin: origin,
          "X-Nova-Cast-Ticket": fresh.ticket,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post("/control/owner", {
          Origin: origin,
          "X-Nova-Cast-Ticket": fresh.ticket,
        })
      ).status,
    ).toBe(403);
    expect(service.create).toHaveBeenCalledExactlyOnceWith(undefined);
    // Legacy grants stay authenticated; removing the extra onboarding UI does
    // not disable revocation or turn a launch ticket into a persistent grant.
    expect((await post("/control/local/ticket")).status).toBe(401);
    for (let i = 0; i < 8; i++)
      expect((await post("/control/local/launch-ticket")).status).toBe(200);
    expect((await post("/control/local/launch-ticket")).status).toBe(429);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

it("issues launch tickets for appliance admission without CAF registration", async () => {
  const origin = "https://nova.example.com";
  const verification = { siteKey: "public", verify: vi.fn() };
  const service = {
    create: vi.fn(async () => ({ ownerToken: "owner", code: "pair" })),
  };
  const server = createServer((req, res) => void control.handle(req, res));
  const control = mountControl(server, {
    origin,
    service: service as any,
    verification,
    // No castAppID — appliance / Cast Streaming must still pair.
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: "{}",
    });
  try {
    const minted = await post("/control/local/launch-ticket");
    expect(minted.status).toBe(200);
    const body = await minted.json();
    expect(body.appID).toBeNull();
    expect(body.ticket).toHaveLength(43);
    expect(verification.verify).not.toHaveBeenCalled();
    const created = await post("/control/owner", {
      Origin: origin,
      "X-Nova-Cast-Ticket": body.ticket,
    });
    expect(created.status).toBe(200);
    expect(service.create).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(verification.verify).not.toHaveBeenCalled();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

it("boots CAF before React with Chromecast Ultra-safe scripts", () => {
  expect(CAST_RECEIVER_BOOT).toBe("6");
  expect(CAST_RECEIVER_HEAD).toContain(CAST_RECEIVER_URL);
  expect(CAST_RECEIVER_HEAD).toContain("document.write");
  expect(CAST_RECEIVER_HEAD).toContain("crypto.randomUUID");
  expect(CAST_RECEIVER_HEAD).toContain("structuredClone");
  expect(CAST_RECEIVER_HEAD).toContain("throwIfAborted");
  expect(CAST_RECEIVER_HEAD).toContain("AbortSignal.timeout");
  expect(CAST_RECEIVER_HEAD).toContain("AbortSignal.any");
  expect(CAST_RECEIVER_HEAD).toContain(
    `window.__novaCastBoot="${CAST_RECEIVER_BOOT}"`,
  );
  expect(CAST_RECEIVER_START).toContain(CAST_NAMESPACE);
  expect(CAST_RECEIVER_START).toContain("disableIdleTimeout");
  expect(CAST_RECEIVER_START).toContain("c.start(");
  expect(CAST_RECEIVER_START).toContain("__novaCast");
  expect(CAST_RECEIVER_START).toContain("if(window.__novaCast)return");
  expect(CAST_RECEIVER_START).toContain("SENDER_CONNECTED");
  expect(CAST_RECEIVER_START).toContain("announceSender");
  expect(CAST_RECEIVER_START).toContain("sendAuthorize");
  expect(CAST_RECEIVER_START).toContain("authorizeRequestID");
  expect(CAST_RECEIVER_START).toContain("JSON.parse");
  expect(CAST_RECEIVER_START).toContain("MessageType");
  expect(CAST_RECEIVER_START).toContain("if(window.__novaCast.handler)");
  expect(CAST_RECEIVER_PAGE).toBe(`/cast?boot=${CAST_RECEIVER_BOOT}`);
  expect(CAST_RECEIVER_CACHE_CONTROL).toContain("no-store");
  for (const script of [CAST_RECEIVER_HEAD, CAST_RECEIVER_START]) {
    expect(script).not.toMatch(/\?\./);
    expect(script).not.toMatch(/\?\?/);
  }
});

it("hoists sync CAF boot ahead of Next.js async chunks in the /cast document", () => {
  // Shape taken from live nova-beta after #7: async /_next chunks precede the
  // layout-injected nova-cast-receiver-head, so Ultra can run React before
  // AbortSignal polyfills and CAF start().
  const productionLike = `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><link rel="preload" as="script" fetchPriority="low" href="/_next/static/chunks/099g0nvl9wv4b.js"/><script src="/_next/static/chunks/29oewg5zqqohz.js" async=""></script><script src="/_next/static/chunks/turbopack-00lfs8mdnyx2y.js" async=""></script><script id="nova-cast-receiver-head" data-nova-cast-boot="${CAST_RECEIVER_BOOT}">${CAST_RECEIVER_HEAD}</script><script id="nova-cast-receiver-start" data-nova-cast-boot="${CAST_RECEIVER_BOOT}">${CAST_RECEIVER_START}</script></head><body></body></html>`;
  const before = castReceiverBootOrder(productionLike);
  expect(before.nextChunk).toBeGreaterThan(-1);
  expect(before.head).toBeGreaterThan(before.nextChunk);
  expect(before.start).toBeGreaterThan(before.head);

  const html = injectCastReceiverBoot(productionLike);
  const after = castReceiverBootOrder(html);
  expect(after.head).toBeGreaterThan(-1);
  expect(after.start).toBeGreaterThan(after.head);
  expect(after.nextChunk).toBeGreaterThan(after.start);
  expect(html.indexOf("data-nova-cast-early=")).toBeGreaterThan(-1);
  expect(html.indexOf("<head>") + "<head>".length).toBe(after.head);
  expect(injectCastReceiverBoot(html)).toBe(html);
  expect(html).toContain("throwIfAborted");
  expect(html).toContain(CAST_RECEIVER_URL);
});

it("decodes gzip /cast bodies before hoisting CAF boot", () => {
  const productionLike = `<!DOCTYPE html><html lang="en"><head><script src="/_next/static/chunks/main.js" async=""></script><script id="nova-cast-receiver-head">${CAST_RECEIVER_HEAD}</script><script id="nova-cast-receiver-start">${CAST_RECEIVER_START}</script></head><body></body></html>`;
  const gz = gzipSync(productionLike);
  expect(gz[0]).toBe(0x1f);
  expect(gz.toString("utf8")).not.toContain("<head>");
  const decoded = decodeCastReceiverBody(gz, "gzip");
  const html = injectCastReceiverBoot(decoded.toString("utf8"));
  const order = castReceiverBootOrder(html);
  expect(
    html.startsWith(
      '<!DOCTYPE html><html lang="en"><head><script data-nova-cast-early=',
    ),
  ).toBe(true);
  expect(order.head).toBeGreaterThan(-1);
  expect(order.nextChunk).toBeGreaterThan(order.start);
  expect(decodeCastReceiverBody(gz, undefined).toString("utf8")).toContain(
    "<head>",
  );
});

it("polyfills AbortSignal helpers only on /cast when the CAF browser lacks them", () => {
  const listeners = new Map<any, Array<(event: { target: any }) => void>>();
  function FakeAbortSignal(this: any) {
    this.aborted = false;
  }
  FakeAbortSignal.prototype.addEventListener = function (
    type: string,
    fn: (event: { target: any }) => void,
  ) {
    if (type !== "abort") return;
    const list = listeners.get(this) || [];
    list.push(fn);
    listeners.set(this, list);
  };
  FakeAbortSignal.prototype.removeEventListener = function (
    type: string,
    fn: (event: { target: any }) => void,
  ) {
    listeners.set(
      this,
      (listeners.get(this) || []).filter((listener) => listener !== fn),
    );
  };
  function FakeAbortController(this: any) {
    this.signal = new (FakeAbortSignal as any)();
  }
  // Chrome 90 abort() ignores the reason argument and has no signal.reason.
  FakeAbortController.prototype.abort = function () {
    if (this.signal.aborted) return;
    this.signal.aborted = true;
    for (const listener of (listeners.get(this.signal) || []).slice())
      listener({ target: this.signal });
  };
  const install = new Function(
    "location",
    "document",
    "window",
    "crypto",
    "AbortSignal",
    "AbortController",
    "DOMException",
    "setTimeout",
    "clearTimeout",
    CAST_RECEIVER_HEAD,
  );
  const cryptoStub = {
    randomUUID() {
      return "00000000-0000-4000-8000-000000000000";
    },
    getRandomValues(bytes: Uint8Array) {
      return bytes.fill(1);
    },
  };
  install(
    { pathname: "/" },
    { readyState: "complete" },
    {},
    cryptoStub,
    FakeAbortSignal,
    FakeAbortController,
    DOMException,
    setTimeout,
    clearTimeout,
  );
  expect((FakeAbortSignal.prototype as any).throwIfAborted).toBeUndefined();
  expect((FakeAbortSignal as any).timeout).toBeUndefined();
  expect((FakeAbortSignal as any).any).toBeUndefined();

  let timeoutFn: (() => void) | undefined;
  let timeoutMs = 0;
  const fakeSetTimeout = (fn: () => void, ms: number) => {
    timeoutFn = fn;
    timeoutMs = ms;
    return 1;
  };
  let cleared = false;
  const fakeClearTimeout = () => {
    cleared = true;
    timeoutFn = undefined;
  };
  install(
    { pathname: "/cast" },
    { readyState: "complete" },
    {},
    cryptoStub,
    FakeAbortSignal,
    FakeAbortController,
    DOMException,
    fakeSetTimeout,
    fakeClearTimeout,
  );

  const live = new (FakeAbortController as any)();
  expect(() => live.signal.throwIfAborted()).not.toThrow();
  const stopped = new Error("stopped");
  live.abort(stopped);
  expect(() => live.signal.throwIfAborted()).toThrow(stopped);

  const bare = new (FakeAbortController as any)();
  bare.signal.aborted = true;
  expect(() => bare.signal.throwIfAborted()).toThrow(/aborted/);

  const timed = (FakeAbortSignal as any).timeout(10000);
  expect(timeoutMs).toBe(10000);
  expect(timed.aborted).toBe(false);
  timeoutFn!();
  expect(timed.aborted).toBe(true);
  expect(cleared).toBe(true);
  expect(() => timed.throwIfAborted()).toThrow(/timed out/);

  const a = new (FakeAbortController as any)();
  const b = new (FakeAbortController as any)();
  const combined = (FakeAbortSignal as any).any([a.signal, b.signal]);
  expect(combined.aborted).toBe(false);
  b.abort(new Error("owner left"));
  expect(combined.aborted).toBe(true);
  expect(() => combined.throwIfAborted()).toThrow("owner left");

  const already = new (FakeAbortController as any)();
  already.abort(new Error("already"));
  const immediate = (FakeAbortSignal as any).any([already.signal, a.signal]);
  expect(immediate.aborted).toBe(true);
  expect(() => immediate.throwIfAborted()).toThrow("already");
});

it("leaves native AbortSignal helpers in place on modern /cast browsers", () => {
  const original = {
    throwIfAborted: AbortSignal.prototype.throwIfAborted,
    timeout: AbortSignal.timeout,
    any: AbortSignal.any,
  };
  new Function("location", "document", "window", "crypto", CAST_RECEIVER_HEAD)(
    { pathname: "/cast" },
    { readyState: "complete" },
    globalThis,
    globalThis.crypto,
  );
  expect(AbortSignal.prototype.throwIfAborted).toBe(original.throwIfAborted);
  expect(AbortSignal.timeout).toBe(original.timeout);
  expect(AbortSignal.any).toBe(original.any);
  delete (globalThis as { __novaCastBoot?: string }).__novaCastBoot;
});

it("announces already-connected senders when CAF becomes ready", () => {
  const listeners = new Map<
    string,
    Array<(event?: { senderId?: string }) => void>
  >();
  const started: Array<Record<string, unknown>> = [];
  const sent: Array<{ id: string | undefined; message: unknown }> = [];
  const senders = [{ id: "sender-0" }];
  const context = {
    addCustomMessageListener(
      _ns: string,
      fn: (event: { senderId: string; data: unknown }) => void,
    ) {
      (context as { message?: typeof fn }).message = fn;
    },
    addEventListener(
      type: string,
      fn: (event?: { senderId?: string }) => void,
    ) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    getSenders() {
      return senders;
    },
    sendCustomMessage(
      _ns: string,
      senderID: string | undefined,
      message: unknown,
    ) {
      if (
        senderID &&
        senderID !== CAST_BROADCAST_SENDER &&
        !listedCastSender(senders, senderID)
      )
        throw new Error("Invalid sender ID");
      sent.push({ id: senderID, message });
    },
    start(options: Record<string, unknown>) {
      started.push(options);
      return Promise.resolve();
    },
  };
  const win: Record<string, unknown> = {
    cast: {
      framework: {
        CastReceiverContext: { getInstance: () => context },
        system: {
          EventType: { READY: "READY", SENDER_CONNECTED: "SENDER_CONNECTED" },
          MessageType: { JSON: "JSON", STRING: "STRING" },
        },
      },
    },
  };
  new Function("location", "window", CAST_RECEIVER_START)(
    { pathname: "/cast" },
    win,
  );
  const boot = win.__novaCast as {
    queue: { senderId: string; data: unknown }[];
    seenSenders: Record<string, boolean>;
    authorizeRequestID?: string;
    handler: ((event: { senderId: string; data: unknown }) => void) | null;
  };
  expect(started[0]).toMatchObject({
    disableIdleTimeout: true,
    customNamespaces: { [CAST_NAMESPACE]: "JSON" },
  });
  expect(boot.queue).toEqual([]);
  for (const fn of listeners.get("READY") || []) fn();
  expect(boot.queue).toEqual([
    { senderId: "sender-0", data: { type: "hello" } },
  ]);
  expect(boot.seenSenders["sender-0"]).toBe(true);
  expect(boot.authorizeRequestID).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  expect(sent).toEqual([
    {
      id: "sender-0",
      message: { type: "authorize", requestID: boot.authorizeRequestID },
    },
    {
      id: undefined,
      message: { type: "authorize", requestID: boot.authorizeRequestID },
    },
  ]);
  for (const fn of listeners.get("SENDER_CONNECTED") || [])
    fn({ senderId: "sender-0" });
  expect(boot.queue).toHaveLength(1);
  const message = (
    context as {
      message?: (event: { senderId: string; data: unknown }) => void;
    }
  ).message;
  message?.({
    senderId: "sender-0",
    data: '{"type":"authorize","requestID":"r"}',
  });
  expect(boot.queue[1]).toEqual({
    senderId: "sender-0",
    data: { type: "authorize", requestID: "r" },
  });
  const hellos: { senderId: string; data: unknown }[] = [];
  boot.authorizeRequestID = undefined;
  boot.handler = (event) => hellos.push(event);
  message?.({
    senderId: "sender-0",
    data: { type: "hello" },
  });
  expect(hellos).toEqual([{ senderId: "sender-0", data: { type: "hello" } }]);
  expect(boot.authorizeRequestID).toBeUndefined();
});

it("asks the unlisted CLI for a ticket from the boot hello path", () => {
  const listeners = new Map<
    string,
    Array<(event?: { senderId?: string }) => void>
  >();
  const sent: Array<{ id: string | undefined; message: unknown }> = [];
  const senders: { id?: string }[] = [];
  const context = {
    addCustomMessageListener(
      _ns: string,
      fn: (event: { senderId: string; data: unknown }) => void,
    ) {
      (context as { message?: typeof fn }).message = fn;
    },
    addEventListener(
      type: string,
      fn: (event?: { senderId?: string }) => void,
    ) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    getSenders() {
      return senders;
    },
    sendCustomMessage(
      _ns: string,
      senderID: string | undefined,
      message: unknown,
    ) {
      if (
        senderID &&
        senderID !== CAST_BROADCAST_SENDER &&
        !listedCastSender(senders, senderID)
      )
        throw new Error("Invalid sender ID");
      sent.push({ id: senderID, message });
    },
    start() {},
  };
  const win: Record<string, unknown> = {
    cast: {
      framework: {
        CastReceiverContext: { getInstance: () => context },
        system: {
          EventType: { READY: "READY", SENDER_CONNECTED: "SENDER_CONNECTED" },
          MessageType: { JSON: "JSON", STRING: "STRING" },
        },
      },
    },
  };
  new Function("location", "window", CAST_RECEIVER_START)(
    { pathname: "/cast" },
    win,
  );
  const message = (
    context as {
      message?: (event: { senderId: string; data: unknown }) => void;
    }
  ).message;
  message?.({ senderId: "sender-0", data: { type: "hello" } });
  const boot = win.__novaCast as { authorizeRequestID?: string };
  expect(sent).toEqual([
    {
      id: undefined,
      message: { type: "authorize", requestID: boot.authorizeRequestID },
    },
  ]);
});
