import { expect, it, vi, afterEach } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { screenshotDraft } from "../control/screenshot.mjs";
import { mountControl } from "../control/service.mjs";
import { commands } from "../control/commands.mjs";
const draftID = "12345678-1234-4234-9234-123456789012";
const missingID = "00000000-0000-4000-8000-000000000001";
const input = { draftID, expectedVersion: 1 };
const fixturePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const noDraft = {
  ok: false,
  error: { code: "draft_unavailable", message: "Draft expired." },
};
const liveDraft = {
  ok: true,
  result: {
    version: 1,
    component: { source: "<h1>Welcome</h1>" },
    display: { container: { width: 320, height: 180 } },
    expiresAt: Date.now() + 60_000,
  },
};
afterEach(() => vi.unstubAllGlobals());

it("does not render without a valid current draft grant", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const service = {
    invoke: vi.fn(async () => ({ ok: false, error: { code: "unauthorized" } })),
  };
  expect(
    (await screenshotDraft(service, "http://worker", input, "bad")).ok,
  ).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  service.invoke.mockResolvedValue({ ok: true, result: { version: 2 } } as any);
  expect(
    (await screenshotDraft(service, "http://worker", input, "valid")).error
      .code,
  ).toBe("conflict");
  expect(fetch).not.toHaveBeenCalled();
});

it("names a missing live draft instead of a generic failure", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const result = await screenshotDraft(
    { invoke: async () => noDraft },
    "http://worker",
    input,
    "token",
  );
  expect(result.ok).toBe(false);
  expect(result.error.code).toBe("draft_unavailable");
  expect(result.error.message).toMatch(/No live draft to screenshot/);
  expect(fetch).not.toHaveBeenCalled();
});

it("returns PNG bytes from the isolated worker without sending a screen credential", async () => {
  const service = {
    invoke: vi.fn(async () => liveDraft),
  };
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ image: fixturePng })),
  );
  vi.stubGlobal("fetch", fetch);
  const result = await screenshotDraft(
    service,
    "http://worker",
    input,
    "private-token",
  );
  expect(result.ok).toBe(true);
  expect(result.result.image).toBe(fixturePng);
  expect(result.result.version).toBe(1);
  expect(JSON.stringify(fetch.mock.calls)).not.toContain("private-token");
});

it("sends no screen credential to the worker and rejects a version changed during capture", async () => {
  const service = {
    invoke: vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        result: { version: 1, component: { source: "hello" }, display: {} },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { version: 2, expiresAt: Date.now() + 10000 },
      }),
  };
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ image: "iVBORtest" })),
  );
  vi.stubGlobal("fetch", fetch);
  const result = await screenshotDraft(
    service,
    "http://worker",
    input,
    "private-token",
  );
  expect(result.error.code).toBe("conflict");
  expect(JSON.stringify(fetch.mock.calls)).not.toContain("private-token");
});

async function withControl(
  options: Record<string, unknown>,
  fn: (origin: string) => Promise<void>,
) {
  const http = createServer((req, res) => void control.handle(req, res));
  const control = mountControl(http, {
    origin: "http://127.0.0.1",
    ...options,
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = `http://127.0.0.1:${(http.address() as any).port}`;
  try {
    await fn(origin);
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
}

it("lists screenshot_draft on hosted MCP and returns an image or an explicit no-draft error", async () => {
  expect(Object.hasOwn(commands, "screenshot_draft")).toBe(true);
  const worker = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/render" && req.method === "POST") {
      res.end(JSON.stringify({ image: fixturePng, width: 320, height: 180 }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  const workerURL = `http://127.0.0.1:${(worker.address() as any).port}`;
  const service = {
    invoke: vi.fn(async (name, args) => {
      if (name === "read_draft" && args.draftID === draftID) return liveDraft;
      return noDraft;
    }),
    health: async () => true,
  };
  try {
    await withControl({ service, previewWorkerURL: workerURL }, async (origin) => {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { StreamableHTTPClientTransport } =
        await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
      const client = new Client({ name: "screenshot-check", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)),
      );
      try {
        const { tools } = await client.listTools();
        expect(tools.some((t) => t.name === "screenshot_draft")).toBe(true);
        const missing = await client.callTool({
          name: "screenshot_draft",
          arguments: {
            controlToken: "a".repeat(32),
            draftID: missingID,
            expectedVersion: 1,
          },
        });
        expect(missing.isError).toBe(true);
        const missingText = JSON.parse(
          (missing.content as any[]).find((c) => c.type === "text").text,
        );
        expect(missingText.error.code).toBe("draft_unavailable");
        expect(missingText.error.message).toMatch(/No live draft to screenshot/);
        const shot = await client.callTool({
          name: "screenshot_draft",
          arguments: {
            controlToken: "a".repeat(32),
            draftID,
            expectedVersion: 1,
          },
        });
        expect(shot.isError, JSON.stringify(shot)).not.toBe(true);
        const image = (shot.content as any[]).find((c) => c.type === "image");
        expect(image.mimeType).toBe("image/png");
        expect(image.data).toBe(fixturePng);
        const http = await fetch(`${origin}/control/screenshot_draft`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + "a".repeat(32),
          },
          body: JSON.stringify({ draftID, expectedVersion: 1 }),
        });
        const body = await http.json();
        expect(body.ok).toBe(true);
        expect(body.result.image).toBe(fixturePng);
      } finally {
        await client.close();
      }
    });
  } finally {
    worker.closeAllConnections();
    await new Promise<void>((resolve) => worker.close(() => resolve()));
  }
});

it("still lists screenshot_draft when the isolated worker is not configured", async () => {
  await withControl(
    {
      service: {
        invoke: async () => noDraft,
        health: async () => true,
      },
    },
    async (origin) => {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { StreamableHTTPClientTransport } =
        await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
      const client = new Client({ name: "screenshot-list", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)),
      );
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toContain("screenshot_draft");
        const missing = await client.callTool({
          name: "screenshot_draft",
          arguments: {
            controlToken: "a".repeat(32),
            draftID: missingID,
            expectedVersion: 1,
          },
        });
        expect(missing.isError).toBe(true);
        expect(
          JSON.parse(
            (missing.content as any[]).find((c) => c.type === "text").text,
          ).error.message,
        ).toMatch(/No live draft to screenshot/);
      } finally {
        await client.close();
      }
    },
  );
});

it("leaves a draft retryable when the isolated worker is busy or offline", async () => {
  const service = { invoke: async () => liveDraft };
  const quality = { record: vi.fn() };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ image: fixturePng })),
      ),
  );
  const capture = () =>
    screenshotDraft(service, "http://worker", input, "token", quality);
  for (let i = 0; i < 2; i++) {
    expect((await capture()).error.code).toBe("unavailable");
    expect(quality.record).not.toHaveBeenCalled();
  }
  expect((await capture()).ok).toBe(true);
  expect(quality.record).toHaveBeenCalledTimes(1);
});
