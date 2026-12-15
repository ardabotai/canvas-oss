import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { once } from "node:events";
import {
  ConnectionClient,
  ConnectionError,
} from "../control/connection-client.ts";

const secret = "s".repeat(32);
type Handler = (
  req: IncomingMessage,
  body: string,
) => { status?: number; body?: unknown; delay?: number; location?: string };

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// A real HTTP peer so redirect, timeout and header behaviour use undici as in production.
async function backend(handler: Handler) {
  const seen: { url: string; auth?: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ url: req.url!, auth: req.headers.authorization, body });
    const reply = handler(req, body);
    if (reply.delay) await new Promise((r) => setTimeout(r, reply.delay));
    if (res.destroyed) return;
    res.writeHead(reply.status ?? 200, {
      "content-type": "application/json",
      ...(reply.location ? { location: reply.location } : {}),
    });
    res.end(
      typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body),
    );
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, seen };
}

describe("construction", () => {
  it.each([
    [{ url: undefined, secret }],
    [{ url: "http://127.0.0.1:1", secret: undefined }],
    [{ url: "http://127.0.0.1:1", secret: "short" }],
  ])("requires a URL and a 32+ character secret %#", (options) => {
    expect(() => new ConnectionClient(options)).toThrow(/Configure/);
  });
  it.each(["ftp://127.0.0.1", "http://user:pass@127.0.0.1"])(
    "rejects non-HTTP or credentialed service URL %s",
    (url) => {
      expect(() => new ConnectionClient({ url, secret })).toThrow(
        "Invalid connection service URL.",
      );
    },
  );
  it("never exposes the shared secret as a public property", () => {
    const client = new ConnectionClient({ url: "http://127.0.0.1:1", secret });
    expect(JSON.stringify(client)).not.toContain(secret);
    expect(Object.values(client)).not.toContain(secret);
  });
});

describe("requests", () => {
  it("posts JSON with the service bearer to the internal action path", async () => {
    const peer = await backend(() => ({
      body: { ok: true, result: { ownerToken: "o", code: "c", expiresAt: 1 } },
    }));
    const client = new ConnectionClient({ url: peer.url, secret });
    await expect(client.create("previous")).resolves.toEqual({
      ownerToken: "o",
      code: "c",
      expiresAt: 1,
    });
    expect(peer.seen).toEqual([
      {
        url: "/internal/create",
        auth: `Bearer ${secret}`,
        body: JSON.stringify({ previousOwner: "previous" }),
      },
    ]);
  });

  it("validates commands locally and never sends invalid input", async () => {
    const peer = await backend(() => ({ body: { ok: true, result: {} } }));
    const client = new ConnectionClient({ url: peer.url, secret });
    await expect(client.invoke("no_such_command", {})).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      client.invoke("get_canvas", { unexpected: true }, "token"),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(peer.seen).toHaveLength(0);
  });

  it("forwards parsed arguments and normalises a missing token to null", async () => {
    const peer = await backend(() => ({ body: { ok: true, result: {} } }));
    const client = new ConnectionClient({ url: peer.url, secret });
    await client.invoke("get_canvas", {});
    expect(JSON.parse(peer.seen[0].body)).toEqual({
      name: "get_canvas",
      args: {},
      token: null,
    });
  });

  it("passes backend failures through without throwing for invoke and resume", async () => {
    const failure = {
      ok: false,
      error: { code: "unauthorized", message: "No." },
    };
    const peer = await backend(() => ({ body: failure }));
    const client = new ConnectionClient({ url: peer.url, secret });
    await expect(client.invoke("get_canvas", {}, "t")).resolves.toEqual(
      failure,
    );
    await expect(client.resumeOwner("t")).resolves.toEqual(failure);
  });

  it("throws a coded ConnectionError when create or revoke fails", async () => {
    const peer = await backend(() => ({
      body: { ok: false, error: { code: "capacity", message: "Full." } },
    }));
    const client = new ConnectionClient({ url: peer.url, secret });
    const created = client.create();
    await expect(created).rejects.toBeInstanceOf(ConnectionError);
    await expect(created).rejects.toMatchObject({
      code: "capacity",
      message: "Full.",
    });
    await expect(client.revokeOwner("t")).rejects.toMatchObject({
      code: "capacity",
    });
  });
});

describe("lost responses", () => {
  const cases: [string, Handler][] = [
    ["HTTP error status", () => ({ status: 502, body: {} })],
    ["non-JSON body", () => ({ body: "<html>" })],
    ["envelope without ok", () => ({ body: { result: {} } })],
    ["failure without error details", () => ({ body: { ok: false } })],
    [
      "redirect",
      () => ({ status: 307, location: "http://127.0.0.1:1/x", body: {} }),
    ],
  ];
  it.each(cases)(
    "reports %s on invoke as unknown_outcome so agents do not blindly retry",
    async (_, handler) => {
      const peer = await backend(handler);
      const client = new ConnectionClient({ url: peer.url, secret });
      await expect(client.invoke("get_canvas", {}, "t")).resolves.toMatchObject(
        { ok: false, error: { code: "unknown_outcome" } },
      );
    },
  );
  it.each(cases)(
    "reports %s on other actions as unavailable",
    async (_, handler) => {
      const peer = await backend(handler);
      const client = new ConnectionClient({ url: peer.url, secret });
      await expect(client.resumeOwner("t")).resolves.toMatchObject({
        ok: false,
        error: { code: "unavailable" },
      });
    },
  );
  it("times out a stalled backend", async () => {
    const peer = await backend(() => ({ delay: 500, body: { ok: true } }));
    const client = new ConnectionClient({
      url: peer.url,
      secret,
      timeout: 50,
    });
    await expect(client.invoke("get_canvas", {}, "t")).resolves.toMatchObject({
      error: { code: "unknown_outcome" },
    });
  });
  it("reports unavailable when the service is unreachable", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("fetch failed");
    });
    const client = new ConnectionClient({
      url: "http://127.0.0.1:1",
      secret,
      fetch,
    });
    await expect(client.resumeOwner("t")).resolves.toMatchObject({
      error: { code: "unavailable" },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe("health", () => {
  it.each([
    [{ status: 200, body: { ok: true } }, true],
    [{ status: 200, body: { ok: "yes" } }, false],
    [{ status: 503, body: { ok: true } }, false],
    [{ status: 200, body: "not json" }, false],
  ])("maps %j to %s", async (reply, healthy) => {
    const peer = await backend(() => reply);
    const client = new ConnectionClient({ url: peer.url, secret });
    await expect(client.health()).resolves.toBe(healthy);
    expect(peer.seen[0]).toMatchObject({
      url: "/internal/health",
      auth: `Bearer ${secret}`,
    });
  });
});
