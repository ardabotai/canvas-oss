import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { startConnections } from "./connections.mjs";
import { ConnectionClient } from "../control/connection-client.ts";

const count = Number(process.env.NOVA_LOAD_CONNECTIONS || 512);
assert(Number.isInteger(count) && count >= 1 && count <= 5000);
const portServer = createServer().listen(0, "127.0.0.1");
await once(portServer, "listening");
const port = portServer.address().port;
await new Promise((r) => portServer.close(r));
const origin = "http://127.0.0.1:3999";
const backend = await startConnections({
  origin,
  port,
  limits: {
    NOVA_MAX_ROOMS: String(count),
    NOVA_MAX_OPERATIONS: String(count * 2),
  },
});
const client = new ConnectionClient({
  url: backend.url,
  secret: backend.secret,
});
const rooms = [];
const metrics = async () =>
  (
    await fetch(`${backend.url}/internal/metrics`, {
      headers: { Authorization: `Bearer ${backend.secret}` },
    })
  ).json();
async function batch(items, fn) {
  for (let i = 0; i < items.length; i += 32)
    await Promise.all(items.slice(i, i + 32).map(fn));
}
try {
  const before = await metrics();
  const start = performance.now();
  await batch(
    Array.from({ length: count }, (_, i) => i),
    async () => {
      const owner = await client.create();
      const ws = new WebSocket(
        `${backend.url.replace("http", "ws")}/control/socket`,
        { origin },
      );
      const room = { owner: owner.ownerToken, ws, commands: 0, revision: 0 };
      rooms.push(room);
      let ready;
      const started = new Promise((r) => (ready = r));
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === "ready") ready();
        if (m.type === "command") {
          room.commands++;
          ws.send(
            JSON.stringify({
              type: "ack",
              id: m.id,
              result: { revision: ++room.revision, receipt: "paint" },
            }),
          );
        }
      });
      await once(ws, "open");
      ws.send(JSON.stringify({ type: "owner", ownerToken: owner.ownerToken }));
      await started;
      const grant = await client.invoke("claim_canvas", { code: owner.code });
      assert.equal(grant.ok, true);
      room.token = grant.result.controlToken;
    },
  );
  const connectMs = performance.now() - start;
  await delay(1000);
  const idle = await metrics();
  assert.equal(idle.sessions.rooms, count);
  assert.equal(idle.sessions.sockets, count);
  const latencies = [];
  await batch(rooms, async (room) => {
    const args = {
      operationID: "load-one",
      expectedRevision: 0,
      direction: "next",
    };
    const start = performance.now();
    const [a, b] = await Promise.all([
      client.invoke("navigate", args, room.token),
      client.invoke("navigate", args, room.token),
    ]);
    assert.equal(a.ok, true);
    assert.deepEqual(a, b);
    assert.equal(room.commands, 1);
    latencies.push(performance.now() - start);
  });
  const active = await metrics();
  await batch(rooms, (room) => client.revokeOwner(room.owner));
  for (let i = 0; i < 100 && (await metrics()).sessions.sockets; i++)
    await delay(20);
  const after = await metrics();
  assert.deepEqual(after.sessions, { rooms: 0, sockets: 0, operations: 0 });
  latencies.sort((a, b) => a - b);
  const report = {
    timestamp: new Date().toISOString(),
    scope:
      "Elixir control transport with real HTTP/WebSockets and synthetic acknowledgements; no browser rendering or Node baseline comparison",
    connections: count,
    invocationRequests: count * 2,
    actualEffects: count,
    connectMs,
    p50Ms: latencies[Math.floor(count * 0.5)],
    p95Ms: latencies[Math.floor(count * 0.95)],
    before,
    idle,
    active,
    after,
  };
  const output = resolve(
    process.env.NOVA_LOAD_REPORT || "../reports/local/nova-elixir/load.json",
  );
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
} finally {
  rooms.forEach((r) => r.ws.terminate());
  await backend.stop();
}
