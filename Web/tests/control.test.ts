import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { ConnectionClient } from "../control/connection-client.ts";
import { mountControl } from "../control/service.mjs";
import { startConnections } from "../script/connections.mjs";
import { commands, schemaFor } from "../control/commands.mjs";
import { toolMetadata } from "../control/tool-metadata.mjs";
import { browserQuickstart, instructions } from "../control/instructions.mjs";
import type { CommandResult } from "../control/contracts.ts";
// Narrows a successful envelope for assertions; failures surface their code.
function resultOf<T = Record<string, any>>(response: CommandResult): T {
  if (!response.ok)
    throw new Error(`Expected ok result, got ${response.error.code}`);
  return response.result as T;
}
const errorCode = (response: CommandResult) =>
  response.ok ? undefined : response.error.code;
let backend: Awaited<ReturnType<typeof startConnections>>;
let service: ConnectionClient;
let server: ReturnType<typeof createServer>;
let origin: string;
let stateDir: string;
let backendOptions: any;
const sockets: WebSocket[] = [],
  owners: string[] = [];
async function freePort() {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
beforeAll(async () => {
  const port = await freePort();
  origin = `http://127.0.0.1:${await freePort()}`;
  const base = fileURLToPath(
    new URL("../ConnectionService/.nova-state/", import.meta.url),
  );
  await mkdir(base, { recursive: true, mode: 0o700 });
  stateDir = await mkdtemp(join(base, "test-"));
  backendOptions = {
    origin,
    port,
    secret: randomBytes(32).toString("base64url"),
    limits: {
      NOVA_MAX_ROOMS: "16",
      NOVA_MAX_OPERATIONS: "4",
      NOVA_STATE_DIR: stateDir,
    },
  };
  backend = await startConnections(backendOptions);
  service = new ConnectionClient({ url: backend.url, secret: backend.secret });
  server = createServer((req, res) => void control.handle(req, res));
  const control = mountControl(server, {
    origin,
    socketOrigin: backend.url,
    service,
  });
  server.listen(Number(new URL(origin).port), "127.0.0.1");
  await once(server, "listening");
}, 120000);
afterEach(async () => {
  await Promise.all(
    owners.splice(0).map((token) => service.revokeOwner(token)),
  );
  sockets.splice(0).forEach((socket) => socket.terminate());
});
afterAll(async () => {
  server?.closeAllConnections();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await backend?.stop();
  if (stateDir) await rm(stateDir, { recursive: true, force: true });
});
async function setup(claimKey?: string) {
  const owner = await service.create();
  owners.push(owner.ownerToken);
  const socket = new WebSocket(
    `${backend.url.replace("http", "ws")}/control/socket`,
    { origin },
  );
  sockets.push(socket);
  const messages: any[] = [];
  socket.on("message", (v) => messages.push(JSON.parse(v.toString())));
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "owner", ownerToken: owner.ownerToken }));
  await expect.poll(() => messages.some((m) => m.type === "ready")).toBe(true);
  const claim = await service.invoke("claim_canvas", {
    code: owner.code,
    ...(claimKey ? { claimKey } : {}),
  });
  expect(claim.ok).toBe(true);
  const ack = async (result: unknown) => {
    await expect
      .poll(() => messages.some((m) => m.type === "command"))
      .toBe(true);
    const command = messages.filter((m) => m.type === "command").at(-1);
    socket.send(JSON.stringify({ type: "ack", id: command.id, result }));
  };
  return {
    owner,
    socket,
    messages,
    token: resultOf<{ controlToken: string }>(claim).controlToken,
    ack,
  };
}
const create = {
  operationID: "one",
  expectedRevision: 0,
  title: "Hello",
  format: "html",
  source: "<h1>Hello</h1>",
};
it("real Elixir grants are single use and separate owner and agent authority", async () => {
  const { owner, token } = await setup();
  expect(token).not.toBe(owner.ownerToken);
  expect(
    await service.invoke("claim_canvas", { code: owner.code }),
  ).toMatchObject({ error: { code: "code_already_claimed" } });
  for (const credential of [owner.ownerToken, "invalid"])
    expect(await service.invoke("get_canvas", {}, credential)).toMatchObject({
      error: { code: "unauthorized" },
    });
});
it("pairing_status verifies a code without consuming it", async () => {
  const created = await service.create();
  owners.push(created.ownerToken);
  const probe = await service.invoke("pairing_status", {
    code: created.code,
  });
  expect(probe.ok).toBe(true);
  expect(resultOf(probe).status).toBe("valid");
  expect(resultOf(probe).expiresInSec).toBeGreaterThan(0);
  // A claimed code probes as claimed; an unknown-but-wellformed code as unknown.
  const { owner } = await setup();
  await expect(
    service.invoke("pairing_status", { code: owner.code }),
  ).resolves.toMatchObject({ ok: true, result: { status: "claimed" } });
  await expect(
    service.invoke("pairing_status", {
      code: "2".repeat(32),
    }),
  ).resolves.toMatchObject({ ok: false, error: { code: "code_unknown" } });
});
it("rejects malformed pairing codes before lookup", async () => {
  for (const name of ["claim_canvas", "pairing_status"])
    await expect(
      service.invoke(name, { code: "!!! not a code !!!" }),
    ).resolves.toMatchObject({ ok: false, error: { code: "code_malformed" } });
});
it("HTTP distinguishes a mistyped code, malformed input, and an existing claim", async () => {
  const { owner } = await setup();
  const typo = (owner.code[0] === "2" ? "3" : "2") + owner.code.slice(1);
  for (const command of ["claim_canvas", "pairing_status"]) {
    for (const [code, status, error] of [
      [typo, 404, "code_unknown"],
      ["O".repeat(32), 400, "code_malformed"],
      ["2".repeat(33), 400, "code_malformed"],
      ["O".repeat(43), 404, "code_unknown"], // Legacy base64url syntax remains valid.
    ] as const) {
      const response = await fetch(`${origin}/control/${command}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code: error } });
    }
  }
  const claimed = await fetch(`${origin}/control/claim_canvas`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: owner.code }),
  });
  expect(claimed.status).toBe(409);
  expect((await claimed.json()).error.message).toContain(
    "Disconnect, then Reconnect",
  );
});
it("serves a machine-readable pairing spec", async () => {
  const response = await fetch(`${origin}/agent.json`);
  expect(response.status).toBe(200);
  const spec = await response.json();
  expect(spec.name).toBe("nova-canvas");
  expect(spec.pairing.codeLength).toBe(32);
  expect(spec.pairing.codeAlphabet).not.toMatch(/[0O1lI]/);
  expect(spec.endpoints.claim_canvas.url).toBe(
    `${origin}/control/claim_canvas`,
  );
  expect(spec.endpoints.pairing_status.unauthenticated).toBe(true);
  expect(spec.errors.map((e: { code: string }) => e.code)).toEqual(
    expect.arrayContaining([
      "code_malformed",
      "code_unknown",
      "code_expired",
      "code_already_claimed",
    ]),
  );
});
it("waits for real WebSocket ack and deduplicates concurrent and completed mutations", async () => {
  const s = await setup();
  const first = service.invoke("create_component", create, s.token);
  const duplicate = service.invoke("create_component", { ...create }, s.token);
  let settled = false;
  void first.then(() => (settled = true));
  await expect
    .poll(() => s.messages.filter((m) => m.type === "command").length)
    .toBe(1);
  expect(settled).toBe(false);
  await s.ack({ revision: 1, receipt: "paint" });
  const result = await first;
  expect(result.ok).toBe(true);
  expect(await duplicate).toEqual(result);
  expect(await service.invoke("create_component", create, s.token)).toEqual(
    result,
  );
  expect(
    await service.invoke(
      "create_component",
      { ...create, title: "Different" },
      s.token,
    ),
  ).toMatchObject({ error: { code: "operation_conflict" } });
  expect(s.messages.filter((m) => m.type === "command")).toHaveLength(1);
});
it("explicit owner replacement revokes old access while a separate tab remains usable", async () => {
  const a = await setup(),
    b = await setup();
  owners.push((await service.create(a.owner.ownerToken)).ownerToken);
  expect(await service.invoke("get_canvas", {}, a.token)).toMatchObject({
    error: { code: "unauthorized" },
  });
  const read = service.invoke("get_canvas", {}, b.token);
  await b.ack({ revision: 0 });
  expect((await read).ok).toBe(true);
});
it("transport loss before ack reports unknown while keeping durable authority", async () => {
  const s = await setup();
  const pending = service.invoke("create_component", create, s.token);
  await expect
    .poll(() => s.messages.some((m) => m.type === "command"))
    .toBe(true);
  s.socket.terminate();
  expect(await pending).toMatchObject({ error: { code: "unknown_outcome" } });
  await expect
    .poll(
      async () =>
        errorCode(await service.invoke("get_canvas", {}, s.token)),
    )
    .toBe("offline");
});
it("adapter timeout is unknown, never automatically retries, and retains the actual single result", async () => {
  const s = await setup();
  const impatient = new ConnectionClient({
    url: backend.url,
    secret: backend.secret,
    timeout: 50,
  });
  const pending = impatient.invoke("create_component", create, s.token);
  await expect
    .poll(() => s.messages.some((m) => m.type === "command"))
    .toBe(true);
  expect(await pending).toMatchObject({ error: { code: "unknown_outcome" } });
  await s.ack({ revision: 1, receipt: "paint" });
  expect(
    await service.invoke("create_component", create, s.token),
  ).toMatchObject({ ok: true });
  expect(s.messages.filter((m) => m.type === "command")).toHaveLength(1);
});
it("bounds receipt history without eviction and frees budgets on revoke", async () => {
  const s = await setup();
  for (let i = 0; i < 4; i++) {
    s.messages.length = 0;
    const result = service.invoke(
      "create_component",
      { ...create, operationID: `op${i}` },
      s.token,
    );
    await s.ack({ revision: 1, receipt: "paint" });
    expect((await result).ok).toBe(true);
  }
  expect(
    await service.invoke("create_component", create, s.token),
  ).toMatchObject({ error: { code: "capacity" } });
  await service.revokeOwner(s.owner.ownerToken);
  const next = await setup();
  const result = service.invoke("create_component", create, next.token);
  await next.ack({ revision: 1, receipt: "paint" });
  expect((await result).ok).toBe(true);
});
it("invalid receipts block subsequent effects after an uncertain commit", async () => {
  const s = await setup();
  const pending = service.invoke("create_component", create, s.token);
  await s.ack({ revision: 1, receipt: "saved" });
  expect(await pending).toMatchObject({ error: { code: "invalid_receipt" } });
  expect(
    await service.invoke(
      "create_component",
      { ...create, operationID: "two" },
      s.token,
    ),
  ).toMatchObject({ error: { code: "busy" } });
});
it("protects internal RPC, WebSocket origin and public owner creation", async () => {
  expect(
    (
      await fetch(`${backend.url}/internal/create`, {
        method: "POST",
        body: "{}",
      })
    ).status,
  ).toBe(401);
  const socket = new WebSocket(
    `${backend.url.replace("http", "ws")}/control/socket`,
    { origin: "https://evil.example" },
  );
  expect(String((await once(socket, "error"))[0])).toContain("403");
  expect(await (await fetch(`${origin}/healthz`)).json()).toEqual({ ok: true });
  const owner = await (
    await fetch(`${origin}/control/owner`, {
      method: "POST",
      headers: { Origin: origin },
    })
  ).json();
  owners.push(owner.ownerToken);
  expect(owner.socketURL).toBe(
    `${backend.url.replace("http", "ws")}/control/socket`,
  );
  expect(JSON.stringify(owner)).not.toContain(backend.secret);
  expect(
    (
      await fetch(`${origin}/control/owner`, {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      })
    ).status,
  ).toBe(403);
});
it("generates instructions and schemas from every tool definition", () => {
  const doc = instructions("https://canvas.example");
  for (const name of Object.keys(commands)) {
    expect(doc).toContain(`/control/${name}`);
    expect(schemaFor(name)).toHaveProperty("type", "object");
  }
  expect(doc).toContain("nova.setState");
  expect(doc).toContain(".agents/skills/nova-canvas/SKILL.md");
  expect(doc).toContain(".claude/skills/nova-canvas/SKILL.md");
  expect(doc).toContain("https://canvas.example/SKILL.md");
  expect(doc).not.toContain('node "$NOVA_CLI"');
  expect(doc).not.toContain("node path/to/src/cli.mjs");
  expect(doc).toContain("curl -fsSL https://downloads.ardabot.ai/install.sh | sh");
  expect(doc).toContain("irm https://downloads.ardabot.ai/install.ps1 | iex");
  expect(doc).toContain("nova-cast --version");
  expect(doc).toContain("https://nova.ardabot.ai/appliance");
  for (const tool of Object.values(toolMetadata)) {
    expect(tool.description).not.toMatch(
      /Node\.js|setup\.sh|native\.binaries|downloads\.ardabot/,
    );
  }
});
it("rejects data outside browser persistence limits", () => {
  let data: any = { value: 1 };
  for (let i = 0; i < 22; i++) data = { nested: data };
  expect(
    commands.set_component_data.schema.safeParse({
      operationID: "one",
      expectedRevision: 0,
      componentID: "id",
      data,
    }).success,
  ).toBe(false);
});
it("accepts set_component_data merge without extra keys", () => {
  expect(
    commands.set_component_data.schema.safeParse({
      operationID: "one",
      expectedRevision: 0,
      componentID: "id",
      merge: true,
      data: { temperature: 54, temps: [50, 54] },
    }).success,
  ).toBe(true);
  expect(
    commands.set_component_data.schema.safeParse({
      operationID: "one",
      expectedRevision: 0,
      componentID: "id",
      data: { temperature: 54 },
      patch: { temperature: 54 },
    }).success,
  ).toBe(false);
});

it("bounds room admission and cannot use agent credentials to attach an owner socket", async () => {
  const s = await setup();
  const socket = new WebSocket(
    `${backend.url.replace("http", "ws")}/control/socket`,
    { origin },
  );
  await once(socket, "open");
  const closed = once(socket, "close");
  socket.send(JSON.stringify({ type: "owner", ownerToken: s.token }));
  expect((await closed)[0]).toBe(1008);
  for (let i = 0; i < 15; i++) owners.push((await service.create()).ownerToken);
  await expect(service.create()).rejects.toMatchObject({ code: "capacity" });
});

it("replaces a stale socket with the same owner credential", async () => {
  const s = await setup();
  const socket = new WebSocket(
    `${backend.url.replace("http", "ws")}/control/socket`,
    { origin },
  );
  sockets.push(socket);
  const messages: any[] = [];
  socket.on("message", (v) => messages.push(JSON.parse(v.toString())));
  await once(socket, "open");
  const closed = once(s.socket, "close");
  socket.send(
    JSON.stringify({ type: "owner", ownerToken: s.owner.ownerToken }),
  );
  expect((await closed)[0]).toBe(4004);
  await expect.poll(() => messages.some((m) => m.type === "ready")).toBe(true);
  expect((await service.resumeOwner(s.owner.ownerToken)).ok).toBe(true);
});

it("recovers lost claims and durable receipts after service restart, then persists explicit revocation", async () => {
  const claimKey = randomBytes(32).toString("base64url");
  const s = await setup(claimKey);
  const first = service.invoke("create_component", create, s.token);
  await s.ack({ revision: 1, receipt: "paint" });
  const committed = await first;
  s.messages.length = 0;
  const script = {
    operationID: "interrupted-script",
    expectedRevision: 1,
    componentID: "c",
    script: "return 1;",
  };
  const pending = service.invoke("execute_script", script, s.token);
  await expect
    .poll(() => s.messages.some((m) => m.type === "command"))
    .toBe(true);
  await backend.stop();
  expect(await pending).toMatchObject({
    ok: false,
    error: { code: "unknown_outcome" },
  });
  backend = await startConnections(backendOptions);
  expect(
    await service.invoke("claim_canvas", { code: s.owner.code, claimKey }),
  ).toMatchObject({
    ok: true,
    result: { controlToken: s.token, recovered: true, expiresAt: null },
  });
  expect(
    (
      await service.invoke("claim_canvas", {
        code: s.owner.code,
        claimKey: randomBytes(32).toString("base64url"),
      })
    ).ok,
  ).toBe(false);
  expect(
    (await service.invoke("claim_canvas", { code: s.owner.code })).ok,
  ).toBe(false);
  expect(await service.invoke("create_component", create, s.token)).toEqual(
    committed,
  );
  expect(await service.invoke("execute_script", script, s.token)).toMatchObject(
    { error: { code: "unknown_outcome" } },
  );
  expect(await service.invoke("get_canvas", {}, s.token)).toMatchObject({
    error: { code: "offline" },
  });
  expect(await service.resumeOwner(s.owner.ownerToken)).toMatchObject({
    ok: true,
    result: { claimed: true },
  });
  const socket = new WebSocket(
    `${backend.url.replace("http", "ws")}/control/socket`,
    { origin },
  );
  sockets.push(socket);
  const messages: any[] = [];
  socket.on("message", (v) => messages.push(JSON.parse(v.toString())));
  await once(socket, "open");
  socket.send(
    JSON.stringify({ type: "owner", ownerToken: s.owner.ownerToken }),
  );
  await expect.poll(() => messages.some((m) => m.type === "ready")).toBe(true);
  expect(messages.some((m) => m.type === "command")).toBe(false);
  const read = service.invoke("get_canvas", {}, s.token);
  await expect
    .poll(() => messages.some((m) => m.type === "command"))
    .toBe(true);
  socket.send(
    JSON.stringify({
      type: "ack",
      id: messages.find((m) => m.type === "command").id,
      result: { revision: 1 },
    }),
  );
  expect(await read).toMatchObject({ ok: true, result: { revision: 1 } });
  const disk = await readFile(join(stateDir, "pairings.dets"));
  for (const secret of [s.token, s.owner.ownerToken, s.owner.code, claimKey])
    expect(disk.includes(Buffer.from(secret))).toBe(false);
  socket.terminate();
  expect(await service.invoke("disconnect_canvas", {}, s.token)).toMatchObject({
    ok: true,
    result: { receipt: "revoked" },
  });
  await backend.stop();
  backend = await startConnections(backendOptions);
  expect(await service.invoke("get_canvas", {}, s.token)).toMatchObject({
    error: { code: "unauthorized" },
  });
  expect(
    (await service.invoke("claim_canvas", { code: s.owner.code, claimKey })).ok,
  ).toBe(false);
  expect((await service.resumeOwner(s.owner.ownerToken)).ok).toBe(false);
}, 60000);

it("persists queued source across a complete service restart, scopes status, and cancels without a browser", async () => {
  const s = await setup();
  s.socket.send(JSON.stringify({ type: "visibility", visible: false }));
  const args = {
    ...create,
    action: "create",
    operationID: "background-restart",
  };
  const queued = await service.invoke("queue_component", args, s.token);
  expect(queued).toMatchObject({ ok: true, result: { status: "queued" } });
  const other = await setup();
  expect(
    await service.invoke(
      "get_operation",
      { operationID: args.operationID },
      other.token,
    ),
  ).toMatchObject({ ok: false, error: { code: "not_found" } });
  expect(
    await service.invoke("get_operation", { operationID: args.operationID }),
  ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  await backend.stop();
  backend = await startConnections(backendOptions);
  expect(
    await service.invoke(
      "get_operation",
      { operationID: args.operationID },
      s.token,
    ),
  ).toEqual(queued);
  expect(await service.invoke("queue_component", args, s.token)).toEqual(
    queued,
  );
  expect(
    await service.invoke(
      "cancel_operation",
      { operationID: args.operationID },
      s.token,
    ),
  ).toMatchObject({ result: { status: "canceled" } });
  expect(await service.invoke("queue_component", args, s.token)).toMatchObject({
    result: { status: "canceled" },
  });
}, 120000);

it("queue schema limits expiry and admits only source creates and updates", () => {
  const input = { ...create, action: "create" };
  expect(commands.queue_component.schema.parse(input).expiresInSeconds).toBe(
    3600,
  );
  for (const expiresInSeconds of [0, -1, 59, 86401, Infinity])
    expect(
      commands.queue_component.schema.safeParse({ ...input, expiresInSeconds })
        .success,
    ).toBe(false);
  for (const action of ["execute_script", "delete", "navigate"])
    expect(
      commands.queue_component.schema.safeParse({ ...input, action }).success,
    ).toBe(false);
  expect(
    commands.queue_component.schema.safeParse({ ...input, action: "update" })
      .success,
  ).toBe(false);
  expect(
    commands.queue_component.schema.safeParse({
      ...input,
      componentID: "wrong-for-create",
    }).success,
  ).toBe(false);
});

it("publishes matching HTTP, MCP, machine-readable and installable agent contracts", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const [agent, skill, spec, savedSkill] = await Promise.all([
    fetch(`${origin}/agent`).then((r) => r.text()),
    fetch(`${origin}/SKILL.md`).then((r) => r.text()),
    fetch(`${origin}/agent.json`).then((r) => r.json()),
    readFile(
      new URL("../skills/nova-canvas/SKILL.md", import.meta.url),
      "utf8",
    ),
  ]);
  expect(agent).toBe(browserQuickstart(origin));
  expect(await (await fetch(`${origin}/agent/quickstart`)).text()).toBe(agent);
  expect(skill).toBe(instructions(origin));
  expect(skill).toContain(agent);
  expect(spec.quickstart).toBe(`${origin}/agent`);
  expect(agent).toContain(spec.firstSession);
  expect(savedSkill).toBe(instructions());
  expect(spec.delivery).toMatchObject({
    source: "complete-payload",
    resumableStreaming: false,
    defaultExpirySeconds: 3600,
    maxExpirySeconds: 86400,
  });
  const client = new Client({ name: "contract-check", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)),
  );
  try {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      Object.keys(commands).sort(),
    );
    for (const tool of tools) {
      const name = tool.name as keyof typeof commands;
      expect(tool.description).toBe(toolMetadata[name].description);
      expect(tool.annotations).toEqual(toolMetadata[name].annotations);
      expect(tool.title).toBe(toolMetadata[name].title);
      expect(spec.endpoints[name].schema).toEqual(schemaFor(name));
      expect(spec.endpoints[name].description).toBe(commands[name].description);
      const { controlToken, ...properties } = tool.inputSchema.properties!;
      expect(properties).toEqual(schemaFor(name).properties);
      expect(tool.inputSchema.definitions).toEqual(schemaFor(name).definitions);
      expect(!!controlToken).toBe(!["claim_canvas"].includes(name));
      const required = (tool.inputSchema.required ?? []).filter(
        (k) => k !== "controlToken",
      );
      expect(required).toEqual(schemaFor(name).required ?? []);
    }
    expect(schemaFor("queue_component").required).not.toContain(
      "expiresInSeconds",
    );
    expect(client.getServerVersion()).toMatchObject({ name: "nova-canvas", title: "Canvas" });
    expect(client.getInstructions()).toContain("Welcome to Canvas");
    expect(client.getInstructions()).toContain("Preview quality loop");
    expect(client.getInstructions()).toContain("Never put previewURL");
    expect(client.getInstructions()).toContain("headed-browser path");
    expect(client.getInstructions()).toContain(
      "LAN Cast Streaming (render with the discovery UUID as screenID) runs on the local stdio MCP on a home computer — not this endpoint",
    );
    expect(client.getInstructions()).toContain(
      "Probe, host_start, tab capture and sink start/recover run inside that render",
    );
    expect(client.getInstructions()).not.toContain("host_start / sink_start");
    expect(toolMetadata.publish_draft.description).toContain("receipt:paint");
    const publishReview = schemaFor("publish_draft").properties?.review as
      | { description?: string }
      | undefined;
    expect(publishReview?.description).toContain(
      "visual if you actually screenshotted",
    );
  } finally {
    await client.close();
  }
});

it("rejects fake and cross-canvas pairing_status tokens", async () => {
  const first = await setup();
  const second = await setup();
  for (const token of ["x".repeat(43), second.token]) {
    expect(await service.invoke("pairing_status", { code: first.owner.code }, token))
      .toMatchObject({ ok: false, error: { code: "unauthorized" } });
  }
  expect(await service.invoke("pairing_status", { code: first.owner.code }, first.token))
    .toMatchObject({ ok: true, result: { status: "claimed" } });
});
