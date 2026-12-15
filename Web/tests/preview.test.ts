import { expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { previewGrants } from "../control/preview-grants.ts";
import { mountControl } from "../control/service.mjs";
import { commands, parseCommand, schemaFor } from "../control/commands.mjs";
import { instructions, instructionsJson, previewQualityLoop } from "../control/instructions.mjs";
import { toolMetadata } from "../control/tool-metadata.mjs";

it("preview capabilities hide credentials, bind origin/key/version and expire without extension", () => {
  let now = 0;
  const grants = previewGrants({
    secret: "test-only-secret",
    origin: "https://nova.test",
    now: () => now,
  });
  const token = grants.issue("private-agent-key", {
    draftID: "draft",
    version: 2,
    expiresAt: 1000,
  });
  expect(Buffer.from(token, "base64url").toString()).not.toContain(
    "private-agent-key",
  );
  expect(grants.read(token)).toEqual({
    controlToken: "private-agent-key",
    draftID: "draft",
    version: 2,
    expiresAt: 1000,
  });
  expect(() => grants.read(token.slice(1))).toThrow();
  expect(() =>
    previewGrants({
      secret: "test-only-secret",
      origin: "https://evil.test",
      now: () => now,
    }).read(token),
  ).toThrow();
  expect(() =>
    previewGrants({
      secret: "other",
      origin: "https://nova.test",
      now: () => now,
    }).read(token),
  ).toThrow();
  expect(() => grants.read("x".repeat(2049))).toThrow();
  now = 1000;
  expect(() => grants.read(token)).toThrow(/expired/);
});

it("agent contracts require the Preview quality loop before paint", () => {
  const text = instructions();
  expect(text).toContain("Preview quality loop");
  expect(text).toContain("Never put previewURL");
  expect(text).toContain("screenshot_draft");
  expect(text).toContain('review: "structural"');
  expect(text).toContain("never publishes a draft");
  expect(previewQualityLoop).toContain('receipt:"paint"');
  expect(instructionsJson().preview.review).toContain("Preview quality loop");
  expect(instructionsJson().interaction.preview).toContain(
    "Keep previewURL private",
  );
  expect(instructionsJson().preview.workflow).toContain("screenshot_draft");
  expect(instructionsJson().endpoints.screenshot_draft.url).toContain(
    "/control/screenshot_draft",
  );
  expect(commands.prepare_draft.description).toContain(
    "Keep previewURL private",
  );
  expect(commands.update_draft.description).toContain("loop update_draft");
  expect(commands.publish_draft.description).toContain("Preview quality loop");
  const publishReview = schemaFor("publish_draft").properties?.review as
    | { description?: string }
    | undefined;
  expect(publishReview?.description).toContain(
    "visual if you actually screenshotted",
  );
  expect(toolMetadata.prepare_draft.description).toContain(
    "Never put previewURL in chat",
  );
  expect(toolMetadata.publish_draft.description).toContain("receipt:paint");
});

it("draft schemas require explicit version and review and refuse source injection into approval", () => {
  const approve = {
    operationID: "p",
    expectedRevision: 0,
    draftID: "d",
    version: 1,
    review: "visual",
  };
  expect(parseCommand("publish_draft", approve)).toEqual(approve);
  for (const change of [
    { version: undefined },
    { review: undefined },
    { review: "guessed" },
    { source: "<script>evil()</script>" },
  ])
    expect(() =>
      parseCommand("publish_draft", { ...approve, ...change }),
    ).toThrow();
  expect(() =>
    parseCommand("prepare_draft", {
      operationID: "p",
      expectedRevision: 0,
      action: "update",
      title: "Test",
      format: "html",
      source: "x",
    }),
  ).toThrow();
});

it("preview HTTP only reads its scoped draft, checks current version and rejects foreign origins", async () => {
  const component = { source: "<h1>private</h1>" };
  const draft = {
    draftID: "d",
    version: 1,
    expiresAt: Date.now() + 30000,
    component,
    display: { container: { width: 100, height: 100 } },
  };
  const service = { invoke: vi.fn(async () => ({ ok: true, result: draft })) };
  const origin = "https://nova.test";
  const previews = previewGrants({ secret: "test-secret", origin });
  const controlToken = "a".repeat(43);
  const token = previews.issue(controlToken, draft);
  const server = createServer((req, res) => void control.handle(req, res));
  const control = mountControl(server, {
    origin,
    previews,
    service: service as any,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const read = (headers = {}) =>
    fetch(url + "/control/draft-preview", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, ...headers },
    });
  try {
    const response = await read();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await response.json()).toEqual({ ok: true, result: draft });
    expect(service.invoke).toHaveBeenLastCalledWith(
      "read_draft",
      { draftID: "d" },
      controlToken,
    );
    expect((await read({ Origin: "null" })).status).toBe(403);
    expect((await read({ Origin: "https://evil.test" })).status).toBe(403);
    expect((await read({ Authorization: "Bearer invalid" })).ok).toBe(false);
    draft.version++;
    expect((await read()).ok).toBe(false);
    draft.version--;
    service.invoke.mockResolvedValueOnce({
      ok: false,
      error: { code: "unauthorized", message: controlToken },
    } as any);
    const revoked = await (await read()).text();
    expect(revoked).not.toContain(controlToken);
    expect(revoked).toContain("preview_unavailable");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
