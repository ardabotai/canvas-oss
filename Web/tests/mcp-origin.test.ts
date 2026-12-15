import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { mountControl } from "../control/service.mjs";
import type { CanvasBackend } from "../control/contracts.ts";

const unexpectedServiceCall = () => {
  throw new Error("Origin checks must not call the connection service");
};
const service = {
  create: vi.fn(unexpectedServiceCall),
  resumeOwner: vi.fn(unexpectedServiceCall),
  revokeOwner: vi.fn(unexpectedServiceCall),
  invoke: vi.fn(unexpectedServiceCall),
  health: vi.fn<CanvasBackend["health"]>(async () => unexpectedServiceCall()),
} satisfies CanvasBackend;

let server: ReturnType<typeof createServer>;
afterEach(async () => {
  server?.closeAllConnections();
  if (server)
    await new Promise<void>((resolve) => server.close(() => resolve()));
});
async function start(oauthEnabled = false) {
  server = createServer((req, res) => {
    void control.handle(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  const control = mountControl(server, {
    origin: "https://nova.example",
    oauthEnabled,
    service,
    mcpAllowedOrigins:
      "https://review.example, *, null, https://invalid.example/path",
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
it("admits anonymous MCP initialize and tool discovery with exact trusted origins", async () => {
  const base = await start();
  for (const origin of [
    undefined,
    "https://nova.example",
    "https://chatgpt.com",
    "https://chat.openai.com",
    "https://review.example",
  ]) {
    for (const method of ["initialize", "tools/list"]) {
      const response = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...headers, ...(origin ? { origin } : {}) },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          ...(method === "initialize"
            ? {
                params: {
                  protocolVersion: "2025-03-26",
                  capabilities: {},
                  clientInfo: { name: "review", version: "1" },
                },
              }
            : {}),
        }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("www-authenticate")).toBeNull();
      expect(response.headers.get("access-control-allow-origin")).toBe(
        origin ?? null,
      );
      if (origin) {
        expect(response.headers.get("vary")).toBe("Origin");
        expect(response.headers.get("access-control-expose-headers")).toBe(
          "mcp-session-id",
        );
      }
      const result = await response.json();
      if (method === "tools/list")
        expect(result.result.tools.length).toBeGreaterThan(0);
    }
  }
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
  ])
    expect((await fetch(`${base}${path}`)).status).toBe(404);
});
it("handles MCP preflight before OAuth authentication", async () => {
  const base = await start(true);
  for (const path of ["/mcp", "/mcp/oauth"]) {
    const response = await fetch(`${base}${path}`, {
      method: "OPTIONS",
      headers: {
        origin: "https://chatgpt.com",
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "content-type,mcp-session-id,mcp-protocol-version,authorization",
      },
    });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://chatgpt.com",
    );
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "content-type, mcp-session-id, mcp-protocol-version, authorization",
    );
  }
  const denied = await fetch(`${base}/mcp/oauth`, {
    method: "POST",
    headers: { ...headers, origin: "https://chatgpt.com" },
    body: "{}",
  });
  expect(denied.status).toBe(401);
  expect(denied.headers.get("www-authenticate")).toContain(
    "/.well-known/oauth-protected-resource/mcp/oauth",
  );
  expect(denied.headers.get("access-control-allow-origin")).toBe(
    "https://chatgpt.com",
  );
});
it("rejects unknown MCP origins and keeps control routes same-origin only", async () => {
  const base = await start();
  for (const origin of [
    "https://evil.example",
    "https://chatgpt.com.evil.example",
    "null",
    "https://invalid.example",
    "http://chatgpt.com",
  ]) {
    for (const method of ["OPTIONS", "POST"]) {
      const response = await fetch(`${base}/mcp`, {
        method,
        headers: { ...headers, origin },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(response.status).toBe(403);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
  }
  for (const path of [
    "/control/owner",
    "/control/claim_canvas",
    "/mcp/extra",
  ]) {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { ...headers, origin: "https://chatgpt.com" },
      body: "{}",
    });
    expect(response.status).toBe(path.startsWith("/control/") ? 403 : 404);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  }
});
it("keeps health probes independent of MCP origin policy", async () => {
  const base = await start();
  for (const origin of [
    undefined,
    "https://chatgpt.com",
    "https://evil.example",
  ]) {
    service.health.mockResolvedValueOnce(true);
    const response = await fetch(`${base}/healthz`, {
      headers: origin ? { origin } : {},
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  }
});

it("requires controlToken on every canvas read and control tool before service access", async () => {
  const { commands } = await import("../control/commands.mjs");
  const base = await start();
  const call = async (method: string, params?: unknown) => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST", headers: { ...headers, origin: "https://chatgpt.com" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const listed = (await call("tools/list")).result.tools;
  expect(listed.map((tool: { name: string }) => tool.name).sort()).toEqual(Object.keys(commands).sort());
  for (const tool of listed) {
    if (["claim_canvas"].includes(tool.name)) {
      expect(tool.inputSchema.properties.controlToken).toBeUndefined();
      continue;
    }
    expect(tool.inputSchema.required).toContain("controlToken");
    const result = await call("tools/call", { name: tool.name, arguments: commands[tool.name as keyof typeof commands].example });
    expect(result.result.isError, tool.name).toBe(true);
    expect(JSON.stringify(result)).toContain("controlToken");
  }
});
