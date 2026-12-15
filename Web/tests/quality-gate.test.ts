import { expect, it } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { mountControl } from "../control/service.mjs";
import { commands, parseCommand } from "../control/commands.mjs";
import {
  gateDecision,
  qualityStore,
  renderFailedLint,
} from "../control/quality-gate.ts";

const draftID = "12345678-1234-4234-9234-123456789012";
const token = "t".repeat(32);
const fixturePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const lint = (findings: { code: string; severity: string }[]) => ({
  version: 1,
  passed: !findings.some((f) => f.severity === "error"),
  errors: findings.filter((f) => f.severity === "error").length,
  warnings: findings.filter((f) => f.severity === "warning").length,
  findings,
});
const clean = lint([{ code: "dead_space", severity: "warning" }]);
const failing = lint([
  { code: "clipped_text", severity: "error" },
  { code: "text_small", severity: "warning" },
]);

it("decides from error-level findings only and records overrides", () => {
  expect(gateDecision(undefined, undefined)).toEqual({
    allowed: true,
    quality: { checked: false },
  });
  expect(gateDecision(clean, undefined)).toEqual({
    allowed: true,
    quality: { checked: true, lintVersion: 1, errors: 0, warnings: 1 },
  });
  const blocked = gateDecision(failing, undefined);
  expect(blocked.allowed).toBe(false);
  if (blocked.allowed) throw Error("expected a blocked decision");
  expect(blocked.error.code).toBe("quality_gate_failed");
  expect(blocked.error.findings).toEqual([
    { code: "clipped_text", severity: "error" },
  ]);
  const overridden = gateDecision(
    failing,
    "Decorative marquee is cropped on purpose.",
  );
  expect(overridden).toEqual({
    allowed: true,
    quality: {
      checked: true,
      lintVersion: 1,
      errors: 1,
      warnings: 1,
      overridden: true,
      overrideReason: "Decorative marquee is cropped on purpose.",
    },
  });
  expect(gateDecision(renderFailedLint, undefined).allowed).toBe(false);
});

it("keys lint by credential, draft and exact version, with TTL and bound", () => {
  let now = 0;
  const store = qualityStore({ max: 2, ttlMs: 100, now: () => now });
  store.record(token, draftID, 1, clean);
  expect(store.get(token, draftID, 1)).toBe(clean);
  expect(store.get(token, draftID, 2)).toBeUndefined();
  expect(store.get("u".repeat(32), draftID, 1)).toBeUndefined();
  store.record(token, draftID, 2, failing);
  store.record(token, draftID, 3, failing);
  expect(store.size).toBe(2);
  expect(store.get(token, draftID, 1)).toBeUndefined(); // evicted oldest
  now = 101;
  expect(store.get(token, draftID, 3)).toBeUndefined(); // expired
});

it("overrideReason is optional, trimmed and bounded in the shared schema", () => {
  const base = {
    operationID: "publish-1",
    expectedRevision: 0,
    draftID,
    version: 1,
    review: "visual",
  };
  expect(parseCommand("publish_draft", base)).toEqual(base);
  expect(
    parseCommand("publish_draft", {
      ...base,
      overrideReason: "  intentional crop of art  ",
    }).overrideReason,
  ).toBe("intentional crop of art");
  expect(() =>
    parseCommand("publish_draft", { ...base, overrideReason: "ok" }),
  ).toThrow();
  expect(() =>
    parseCommand("publish_draft", { ...base, overrideReason: "x".repeat(501) }),
  ).toThrow();
  expect(commands.publish_draft.description).toMatch(/quality_gate_failed/);
});

async function harness(
  workerLint: unknown,
  run: (
    call: (name: string, body: object) => Promise<any>,
    calls: any[],
  ) => Promise<void>,
  workerStatus = 200,
) {
  let renders = 0;
  const worker = createServer((req, res) => {
    renders++;
    res.setHeader("content-type", "application/json");
    res.writeHead(workerStatus);
    res.end(
      workerStatus === 200
        ? JSON.stringify({
            image: fixturePng,
            width: 320,
            height: 180,
            lint: workerLint,
          })
        : '{"error":"Preview rendering failed"}',
    );
  });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  const calls: any[] = [];
  const service = {
    invoke: async (name: string, args: any) => {
      calls.push({ name, args });
      if (name === "read_draft")
        return {
          ok: true,
          result: {
            version: args.draftID === draftID ? 1 : 9,
            component: { source: "<h1>x</h1>" },
            display: { container: { width: 320, height: 180 } },
            expiresAt: Date.now() + 60_000,
          },
        };
      if (name === "publish_draft")
        return { ok: true, result: { receipt: "paint" } };
      return { ok: false, error: { code: "not_found" } };
    },
    health: async () => true,
  };
  const http = createServer((req, res) => void control.handle(req, res));
  const control = mountControl(http, {
    origin: "http://127.0.0.1",
    service: service as any,
    previewWorkerURL: `http://127.0.0.1:${(worker.address() as any).port}`,
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = `http://127.0.0.1:${(http.address() as any).port}`;
  const call = async (name: string, body: object) =>
    (
      await fetch(`${origin}/control/${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
        },
        body: JSON.stringify(body),
      })
    ).json();
  try {
    await run(call, calls);
  } finally {
    http.closeAllConnections();
    await new Promise<void>((r) => http.close(() => r()));
    worker.closeAllConnections();
    await new Promise<void>((r) => worker.close(() => r()));
  }
  return renders;
}

const publish = {
  operationID: "publish-1",
  expectedRevision: 0,
  draftID,
  version: 1,
  review: "visual",
};

it("blocks publish on screenshot lint errors, then allows a recorded override", async () => {
  await harness(failing, async (call, calls) => {
    const shot = await call("screenshot_draft", {
      draftID,
      expectedVersion: 1,
    });
    expect(shot.ok).toBe(true);
    expect(shot.result.lint.errors).toBe(1);
    const blocked = await call("publish_draft", publish);
    expect(blocked.ok).toBe(false);
    expect(blocked.error.code).toBe("quality_gate_failed");
    expect(calls.some((c) => c.name === "publish_draft")).toBe(false);
    const reason = "Ticker text is intentionally clipped by design.";
    const ok = await call("publish_draft", {
      ...publish,
      operationID: "publish-2",
      overrideReason: reason,
    });
    expect(ok.ok).toBe(true);
    expect(ok.result.receipt).toBe("paint");
    expect(ok.result.quality).toMatchObject({
      checked: true,
      errors: 1,
      overridden: true,
      overrideReason: reason,
    });
    // The browser never sees the gate-only field.
    const forwarded = calls.find((c) => c.name === "publish_draft");
    expect(forwarded.args).not.toHaveProperty("overrideReason");
  });
});

it("lints on demand when publishing without a screenshot, reusing one render", async () => {
  const renders = await harness(clean, async (call) => {
    const ok = await call("publish_draft", {
      ...publish,
      review: "structural",
    });
    expect(ok.ok).toBe(true);
    expect(ok.result.quality).toEqual({
      checked: true,
      lintVersion: 1,
      errors: 0,
      warnings: 1,
    });
  });
  expect(renders).toBe(1);
});

it("treats an isolated render failure as a blocking, overridable finding", async () => {
  await harness(
    undefined,
    async (call) => {
      const blocked = await call("publish_draft", publish);
      expect(blocked.error.code).toBe("quality_gate_failed");
      expect(blocked.error.findings[0].code).toBe("isolated_render_failed");
    },
    422,
  );
});

it("publishes unchecked when no isolated worker is configured", async () => {
  const http = createServer((req, res) => void control.handle(req, res));
  const service = {
    invoke: async (name: string) =>
      name === "publish_draft"
        ? { ok: true, result: { receipt: "paint" } }
        : { ok: false },
    health: async () => true,
  };
  const control = mountControl(http, {
    origin: "http://127.0.0.1",
    service: service as any,
    previewWorkerURL: "",
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    const res = await fetch(
      `http://127.0.0.1:${(http.address() as any).port}/control/publish_draft`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
        },
        body: JSON.stringify(publish),
      },
    );
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.result.quality).toEqual({ checked: false });
  } finally {
    http.closeAllConnections();
    await new Promise<void>((r) => http.close(() => r()));
  }
});
