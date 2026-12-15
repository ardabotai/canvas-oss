import test from "node:test";
import assert from "node:assert/strict";
import { CanvasOwnerAuth } from "./canvas-owner-auth.mjs";
test("Canvas owner boundary rejects agent/other owner and rechecks revocation", async () => {
  const token = "synthetic-owner-token-".repeat(3);
  let claimed = true,
    revoked = 0,
    calls = [];
  const auth = new CanvasOwnerAuth({
    scope: ["canvas", "provider", "host"],
    ownerToken: token,
    connectionClient: {
      async resumeOwner(t) {
        calls.push(t);
        return { ok: true, result: { claimed } };
      },
    },
    onRevoke() {
      revoked++;
    },
  });
  await assert.rejects(
    auth.login("canvas", "synthetic-agent-token-".repeat(3)),
  );
  assert.equal(calls.length, 0);
  const grant = await auth.login("canvas", token);
  assert.equal(await auth.valid(grant), true);
  claimed = false;
  assert.equal(await auth.valid(grant), false);
  assert.equal(revoked, 1);
  assert.equal(await auth.valid(grant), false);
});
test("Canvas identity service interruption and in-flight revoke fail closed", async () => {
  let release;
  const auth = new CanvasOwnerAuth({
    scope: ["canvas", "provider", "host"],
    ownerToken: "synthetic-owner".repeat(4),
    connectionClient: {
      resumeOwner() {
        return new Promise((r) => (release = r));
      },
    },
    onRevoke() {},
  });
  const pending = auth.login("canvas", "synthetic-owner".repeat(4));
  await Promise.resolve();
  auth.revoke();
  release({ ok: true, result: { claimed: true } });
  await assert.rejects(pending);
  const unavailable = new CanvasOwnerAuth({
    scope: ["canvas", "provider", "host"],
    ownerToken: "synthetic-owner".repeat(4),
    connectionClient: {
      async resumeOwner() {
        throw Error("do not expose service internals");
      },
    },
    onRevoke() {},
  });
  await assert.rejects(
    unavailable.login("canvas", "synthetic-owner".repeat(4)),
    /owner_login_failed/,
  );
});

test("stale verification cannot revoke a newer owner grant", async () => {
  let delayed,
    hold = false;
  const auth = new CanvasOwnerAuth({
    scope: ["canvas", "provider", "host"],
    ownerToken: "synthetic-owner".repeat(4),
    connectionClient: {
      async resumeOwner() {
        if (hold) {
          hold = false;
          return new Promise((r) => (delayed = r));
        }
        return { ok: true, result: { claimed: true } };
      },
    },
    onRevoke() {
      assert.fail("stale response revoked new grant");
    },
  });
  const first = await auth.login("canvas", "synthetic-owner".repeat(4));
  hold = true;
  const pending = auth.valid(first);
  const next = await auth.login("canvas", "synthetic-owner".repeat(4));
  delayed({ ok: false });
  assert.equal(await pending, false);
  assert.equal(await auth.valid(next), true);
});

test("server uses async Canvas ownership checks and background revocation", async () => {
  const { serveSession } = await import("./server.mjs");
  let claimed = true,
    suspended = 0;
  const session = {
    scope: ["canvas", "provider", "host"],
    suspend() {
      suspended++;
    },
    async close() {},
    async beginHandoff() {
      return { token: "synthetic", expiresAt: Date.now() + 10000 };
    },
  };
  const auth = new CanvasOwnerAuth({
    scope: session.scope,
    ownerToken: "synthetic-owner".repeat(4),
    connectionClient: {
      async resumeOwner() {
        return { ok: true, result: { claimed } };
      },
    },
    onRevoke() {
      session.suspend();
    },
  });
  const app = await serveSession(session, {
    ownerCapability: "o".repeat(40),
    agentCapability: "a".repeat(40),
    receiverCapability: "r".repeat(40),
    ownerAuth: auth,
  });
  const post = (path, body = {}, cookie = "") =>
    fetch(app.origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post("/owner/handoff")).status, 400);
    const legacy = await fetch(app.origin + "/owner/handoff", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + "o".repeat(40),
      },
      body: "{}",
    });
    assert.equal(legacy.status, 400);
    assert.equal((await post("/owner/logout")).status, 400);
    const login = await post("/owner/login", {
      user: "canvas",
      password: "synthetic-owner".repeat(4),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal((await post("/owner/handoff", {}, cookie)).status, 200);
    const before = suspended;
    claimed = false;
    await new Promise((r) => setTimeout(r, 1250));
    assert.ok(suspended > before);
    assert.equal((await post("/owner/handoff", {}, cookie)).status, 400);
  } finally {
    await app.close();
  }
});
