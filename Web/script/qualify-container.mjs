import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { waitForHealth } from "./wait-for-health.mjs";
import assert from "node:assert/strict";
import WebSocket from "ws";

const port = Number(process.env.NOVA_QUALIFY_PORT || 3110);
const origin = `http://127.0.0.1:${port}`;
const env = {
  ...process.env,
  NOVA_CONTROL_SECRET: randomBytes(32).toString("base64url"),
  NOVA_PUBLIC_ORIGIN: origin,
  NOVA_LISTEN: `127.0.0.1:${port}`,
  NOVA_REQUESTS_PER_MINUTE: "1000",
  NOVA_COMMANDS_PER_MINUTE: "1000",
  NOVA_CREATE_PER_MINUTE: "1000",
  NOVA_CLAIM_PER_MINUTE: "1000",
  // Matches the mocked Google SDK in cast.spec.ts; never a production app ID.
  NOVA_CAST_APP_ID: "1234ABCD",
};
const cwd = new URL("../../", import.meta.url);
const compose = [
  "compose",
  "-p",
  "nova-elixir-qualification",
  "-f",
  "Web/compose.yaml",
];
const run = (cmd, args, overrides = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...env, ...overrides },
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(Error(`${cmd} exited ${code}`)),
    );
  });
const health = () => waitForHealth(`${origin}/healthz`);

try {
  // This isolated test project uses a new encryption key for every run.
  await run("docker", [...compose, "down", "--volumes", "--remove-orphans"]);
  if (process.env.NOVA_QUALIFY_SKIP_BUILD === "1") {
    console.log(
      "Using existing qualification images; image build explicitly skipped.",
    );
  } else {
    await run("docker", [...compose, "build"]);
  }
  await run("docker", [...compose, "up", "-d"]);
  await health();
  assert.equal((await fetch(`${origin}/internal/health`)).status, 404);
  await run("pnpm", ["--dir", "Web", "e2e"], {
    NOVA_EXTERNAL_SERVER: "1",
    NOVA_TEST_ORIGIN: origin,
  });

  // Shorten only this fixture's TTL through release RPC, keeping the actual
  // Session -> Socket -> Caddy expiry path. Capture credentials without logging.
  const expiring = JSON.parse(
    execFileSync(
      "docker",
      [
        ...compose,
        "exec",
        "-T",
        "connections",
        "bin/nova_connections",
        "rpc",
        "NovaConnections.Index.create(pair_ttl: 3000) |> Jason.encode!() |> IO.puts()",
      ],
      { cwd, env, encoding: "utf8", timeout: 10000 },
    ).trim(),
  ).result;
  const expiringSocket = new WebSocket(
    `${origin.replace("http", "ws")}/control/socket`,
    { origin },
  );
  await once(expiringSocket, "open", { signal: AbortSignal.timeout(2000) });
  const expired = once(expiringSocket, "close", {
    signal: AbortSignal.timeout(10000),
  });
  expiringSocket.send(
    JSON.stringify({ type: "owner", ownerToken: expiring.ownerToken }),
  );
  assert.equal((await expired)[0], 4001);
  const expiredClaim = await fetch(`${origin}/control/claim_canvas`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: expiring.code }),
  }).then((r) => r.json());
  assert.equal(expiredClaim.error.code, "code_expired");
  console.log(
    "Real release pairing expiry passed: close code 4001 and expired code rejected.",
  );

  // A real release restart preserves the grant and uncertain receipt.
  // The owner resumes without pairing; interrupted actions are never replayed.
  const owner = await (
    await fetch(`${origin}/control/owner`, {
      method: "POST",
      headers: { Origin: origin },
    })
  ).json();
  assert.equal(
    owner.socketURL,
    `${origin.replace("http", "ws")}/control/socket`,
  );
  const ws = new WebSocket(owner.socketURL, { origin });
  await once(ws, "open");
  const ready = once(ws, "message");
  ws.send(JSON.stringify({ type: "owner", ownerToken: owner.ownerToken }));
  assert.equal(JSON.parse((await ready)[0].toString()).type, "ready");
  const claimKey = randomBytes(32).toString("base64url");
  const grant = await (
    await fetch(`${origin}/control/claim_canvas`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: owner.code, claimKey }),
    })
  ).json();
  assert.equal(grant.ok, true);
  const command = new Promise((resolve) =>
    ws.on("message", (bytes) => {
      if (JSON.parse(bytes.toString()).type === "command") resolve();
    }),
  );
  const pending = fetch(`${origin}/control/execute_script`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${grant.result.controlToken}`,
    },
    body: JSON.stringify({
      operationID: "restart-check",
      expectedRevision: 0,
      componentID: "c",
      script: "return 1",
    }),
  }).then((r) => r.json());
  await command;
  const closed = once(ws, "close");
  await run("docker", [...compose, "restart", "connections"]);
  await closed;
  assert.equal((await pending).error.code, "unknown_outcome");
  await health();
  const offline = await (
    await fetch(`${origin}/control/get_canvas`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${grant.result.controlToken}`,
      },
      body: "{}",
    })
  ).json();
  assert.equal(offline.error.code, "offline");
  const recovered = await fetch(`${origin}/control/claim_canvas`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: owner.code, claimKey }),
  }).then((r) => r.json());
  assert.equal(recovered.result.controlToken, grant.result.controlToken);
  const resumed = await fetch(`${origin}/control/owner`, {
    method: "PATCH",
    headers: { Origin: origin, Authorization: `Bearer ${owner.ownerToken}` },
  }).then((r) => r.json());
  assert.equal(resumed.claimed, true);
  const next = new WebSocket(resumed.socketURL, { origin });
  await once(next, "open");
  const attached = once(next, "message");
  next.send(JSON.stringify({ type: "owner", ownerToken: owner.ownerToken }));
  await attached;
  let scripts = 0;
  next.on("message", (bytes) => {
    const message = JSON.parse(bytes.toString());
    if (message.type !== "command") return;
    if (message.name === "execute_script") scripts++;
    else
      next.send(
        JSON.stringify({
          type: "ack",
          id: message.id,
          result: { revision: 0, components: [] },
        }),
      );
  });
  const control = (name, args = {}) =>
    fetch(`${origin}/control/${name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${grant.result.controlToken}`,
      },
      body: JSON.stringify(args),
    }).then((r) => r.json());
  assert.equal((await control("get_canvas")).ok, true);
  assert.equal(
    (
      await control("execute_script", {
        operationID: "restart-check",
        expectedRevision: 0,
        componentID: "c",
        script: "return 1",
      })
    ).error.code,
    "unknown_outcome",
  );
  assert.equal(scripts, 0);
  const revoked = once(next, "close");
  assert.equal((await control("disconnect_canvas")).ok, true);
  assert.equal((await revoked)[0], 4003);
  await run("docker", [...compose, "restart", "connections"]);
  await health();
  assert.equal((await control("get_canvas")).error.code, "unauthorized");
  console.log(
    "Container qualification passed: browser suite, private RPC isolation, expiry, durable restart/resume, recoverable claim, no uncertain replay, and persistent agent revocation.",
  );
} finally {
  await run("docker", [...compose, "down", "--volumes", "--remove-orphans"]);
}
