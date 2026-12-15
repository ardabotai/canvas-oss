import test from "node:test";
import assert from "node:assert/strict";
import { FixtureOwnerAuth } from "./owner-auth.mjs";
test("synthetic owner grants rotate, expire, revoke and throttle failed login", () => {
  let now = 1;
  const auth = new FixtureOwnerAuth({
    user: "owner",
    password: "synthetic-password-only",
    now: () => now,
    ttlMs: 1000,
  });
  const a = auth.login("owner", "synthetic-password-only");
  assert.equal(auth.valid(a), true);
  const b = auth.login("owner", "synthetic-password-only");
  assert.equal(auth.valid(a), false);
  assert.equal(auth.valid(b), true);
  now = 1002;
  assert.equal(auth.valid(b), false);
  assert.equal(auth.expired(), true);
  for (let i = 0; i < 5; i++)
    assert.throws(() => auth.login("other", "synthetic-password-only"));
  assert.throws(() => auth.login("owner", "synthetic-password-only"));
  now += 30001;
  const c = auth.login("owner", "synthetic-password-only");
  auth.revoke();
  assert.equal(auth.valid(c), false);
});

test("HTTP owner identity, logout/expiry, scope rejection and idempotent shutdown", async () => {
  const { serveSession } = await import("./server.mjs");
  let now = 1,
    suspended = 0,
    closed = 0;
  const auth = new FixtureOwnerAuth({
    user: "owner",
    password: "synthetic-password-only",
    now: () => now,
    ttlMs: 1000,
  });
  const session = {
    scope: ["owner", "fixture", "host"],
    suspend() {
      suspended++;
    },
    async close() {
      closed++;
    },
    async beginHandoff() {
      return { token: "synthetic-ticket", expiresAt: now + 60 };
    },
    ownerValid() {},
    claim() {
      return "synthetic-grant";
    },
  };
  const caps = {
    ownerCapability: "o".repeat(40),
    agentCapability: "a".repeat(40),
    receiverCapability: "r".repeat(40),
  };
  await assert.rejects(
    serveSession(
      { ...session, scope: ["other", "fixture", "host"] },
      { ...caps, ownerAuth: auth },
    ),
  );
  const app = await serveSession(session, { ...caps, ownerAuth: auth });
  const post = async (path, body = {}, cookie = "", extra = {}) =>
    fetch(app.origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, ...extra },
      body: JSON.stringify(body),
    });
  try {
    assert.equal(
      (
        await post("/owner/login", {
          user: "other",
          password: "synthetic-password-only",
        })
      ).status,
      400,
    );
    const r = await post("/owner/login", {
      user: "owner",
      password: "synthetic-password-only",
    });
    assert.equal(r.status, 200);
    const cookie = r.headers.get("set-cookie").split(";")[0];
    assert.equal((await post("/owner/handoff", {}, cookie)).status, 200);
    assert.equal(
      (
        await post("/owner/handoff", {}, cookie, {
          origin: "https://attacker.invalid",
        })
      ).status,
      400,
    );
    const before = suspended;
    assert.equal((await post("/private/check")).status, 400);
    assert.equal(suspended, before);
    assert.equal((await post("/owner/logout", {}, cookie)).status, 200);
    assert.equal((await post("/owner/handoff", {}, cookie)).status, 400);
    const login = await post("/owner/login", {
      user: "owner",
      password: "synthetic-password-only",
    });
    const renewed = login.headers.get("set-cookie").split(";")[0];
    const beforeExpiry = suspended;
    now = 1002;
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(suspended > beforeExpiry);
    assert.equal((await post("/owner/handoff", {}, renewed)).status, 400);
  } finally {
    await Promise.all([app.close(), app.close()]);
    assert.equal(closed, 1);
  }
});

test("local TLS owner flow uses Secure cookies and no global trust changes", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { request } = await import("node:https");
  const { serveSession } = await import("./server.mjs");
  const dir = await mkdtemp(join(tmpdir(), "canvas-fixture-tls-"));
  let app;
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    const cert = await readFile(join(dir, "cert.pem")),
      key = await readFile(join(dir, "key.pem"));
    const session = {
      scope: ["owner", "fixture", "host"],
      suspend() {},
      async close() {},
    };
    app = await serveSession(session, {
      ownerCapability: "o".repeat(40),
      agentCapability: "a".repeat(40),
      receiverCapability: "r".repeat(40),
      ownerAuth: new FixtureOwnerAuth({
        user: "owner",
        password: "synthetic-password-only",
      }),
      tls: { key, cert },
    });
    const r = await new Promise((resolve, reject) => {
      const req = request(
        app.origin + "/owner/login",
        {
          method: "POST",
          ca: cert,
          headers: { "content-type": "application/json" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res));
        },
      );
      req.on("error", reject);
      req.end(
        JSON.stringify({ user: "owner", password: "synthetic-password-only" }),
      );
    });
    assert.equal(r.statusCode, 200);
    assert.match(r.headers["set-cookie"][0], /; Secure/);
    assert.match(r.headers["set-cookie"][0], /HttpOnly/);
  } finally {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed broker bind rejects cleanly and suspends instead of unhandled error", async () => {
  const { Server } = await import("node:http");
  const { serveSession } = await import("./server.mjs");
  const original = Server.prototype.listen;
  let suspended = 0;
  Server.prototype.listen = function () {
    queueMicrotask(() => this.emit("error", Error("synthetic bind failure")));
    return this;
  };
  try {
    await assert.rejects(
      serveSession(
        {
          scope: ["owner", "fixture", "host"],
          suspend() {
            suspended++;
          },
        },
        {
          ownerCapability: "o".repeat(40),
          agentCapability: "a".repeat(40),
          receiverCapability: "r".repeat(40),
        },
      ),
      /broker_start_failed/,
    );
    assert.equal(suspended, 1);
  } finally {
    Server.prototype.listen = original;
  }
});

test("legacy capability bootstrap does not advertise revocation by logout", async () => {
  const { serveSession } = await import("./server.mjs");
  const app = await serveSession(
    { scope: ["owner", "fixture", "host"], suspend() {}, async close() {} },
    {
      ownerCapability: "o".repeat(40),
      agentCapability: "a".repeat(40),
      receiverCapability: "r".repeat(40),
    },
  );
  try {
    const r = await fetch(app.origin + "/owner/logout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + "o".repeat(40),
      },
      body: "{}",
    });
    assert.equal(r.status, 400);
  } finally {
    await app.close();
  }
});
