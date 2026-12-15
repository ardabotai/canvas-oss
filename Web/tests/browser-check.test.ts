import { afterEach, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createServer } from "node:http";
import { browserCheck } from "../control/browser-check.ts";
import { mountControl } from "../control/service.mjs";

const origin = "https://nova.example.com";
const env = {
  NODE_ENV: "test" as const,
  NOVA_REQUIRE_BROWSER_CHECK: "1",
  NOVA_TURNSTILE_SITE_KEY: "public",
  NOVA_TURNSTILE_SECRET: "private",
};
const req = (token: unknown) => ({
  headers: { "x-nova-browser-token": token },
  socket: { remoteAddress: "127.0.0.1" },
});
const valid = {
  success: true,
  hostname: "nova.example.com",
  action: "nova_canvas",
};
afterEach(() => vi.unstubAllEnvs());

it("fails closed for incomplete hosted configuration", () => {
  expect(() =>
    browserCheck({
      origin,
      env: { NODE_ENV: "test", NOVA_REQUIRE_BROWSER_CHECK: "1" },
    }),
  ).toThrow();
});
it.each([undefined, "", "x".repeat(2049), ["token"]])(
  "rejects missing or malformed proof before verification",
  async (token) => {
    const request = vi.fn();
    await expect(
      browserCheck({ origin, env, request }).verify(req(token) as any),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(request).not.toHaveBeenCalled();
  },
);
it.each([
  { success: false },
  { ...valid, hostname: "attacker.example" },
  { ...valid, action: "different" },
])("requires success, exact hostname, and action", async (result) => {
  const request = vi.fn(async () => Response.json(result));
  await expect(
    browserCheck({ origin, env, request }).verify(req("proof") as any),
  ).rejects.toMatchObject({ code: "forbidden" });
});
it("does not retry an unavailable verification or expose provider errors", async () => {
  const request = vi.fn(async () => {
    throw Error("private upstream details");
  });
  await expect(
    browserCheck({ origin, env, request }).verify(req("proof") as any),
  ).rejects.toMatchObject({
    code: "unavailable",
    message: expect.not.stringContaining("private"),
  });
  expect(request).toHaveBeenCalledTimes(1);
});
it("gates real owner HTTP requests, denies replay, and leaves agent tools ungated", async () => {
  const used = new Set();
  const request = vi.fn(async (_: unknown, options: any) => {
    const token = options.body.get("response");
    const success = token === "proof" && !used.has(token);
    used.add(token);
    return Response.json({ ...valid, success });
  });
  const service = {
    create: vi.fn(async () => ({ ownerToken: "owner" })),
    invoke: vi.fn(async () => ({ ok: true })),
  };
  const server = createServer((req, res) => {
    void control.handle(req, res);
  });
  const control = mountControl(server, {
    origin,
    service: service as any,
    verification: browserCheck({ origin, env, request }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const call = (token?: string) =>
      fetch(url + "/control/owner", {
        method: "POST",
        headers: {
          Origin: origin,
          ...(token ? { "X-Nova-Browser-Token": token } : {}),
        },
      });
    expect((await call()).status).toBe(403);
    expect(service.create).not.toHaveBeenCalled();
    expect((await call("proof")).status).toBe(200);
    expect((await call("proof")).status).toBe(403);
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(
      (
        await fetch(url + "/control/claim_canvas", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: "pair" }),
        })
      ).status,
    ).toBe(200);
    expect(service.invoke).toHaveBeenCalledOnce();
    const config = await (await fetch(url + "/control/browser-config")).json();
    expect(config).toEqual({ siteKey: "public" });
    // Failed attempts count too; rate limiting happens before the external check.
    for (let i = 0; i < 7; i++)
      expect((await call("invalid")).status).toBe(403);
    const verifications = request.mock.calls.length;
    expect((await call("invalid")).status).toBe(429);
    expect(request).toHaveBeenCalledTimes(verifications);
    for (let i = 0; i < 29; i++) {
      await fetch(url + "/control/claim_canvas", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "pair" }),
      });
    }
    const mcp = await fetch(url + "/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "claim_canvas", arguments: { code: "a".repeat(43) } },
      }),
    });
    const result = await mcp.json();
    expect(result.result.isError).toBe(true);
    expect(JSON.parse(result.result.content[0].text).error.code).toBe(
      "rate_limit",
    );
    expect(service.invoke).toHaveBeenCalledTimes(30);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

it("keeps the production request budget at 300 by default", async () => {
  const server = createServer((req, res) => void control.handle(req, res));
  const control = mountControl(server, {
    origin,
    service: {} as any,
    verification: { siteKey: "public", verify: async () => {} },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}/control/browser-config`;
  try {
    for (let i = 0; i < 300; i++) expect((await fetch(url)).status).toBe(200);
    const blocked = await fetch(url);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
