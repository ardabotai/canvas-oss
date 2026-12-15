import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { MediaSession, PrivateVault, exact, equal } from "./session.mjs";
const adapter = {
  controlledFixture: true,
  presentation: "trusted-fixture-whole-tab-v1",
  origin: "http://127.0.0.1:1234",
  startPath: "/login",
  playbackPaths: ["/player"],
  media: [],
};
const create = (extra) =>
  new MediaSession({ scope: ["user", "provider", "host"], adapter, ...extra });
test("new real-provider enablement is unavailable in controlled foundation", () => {
  assert.throws(
    () =>
      create({ adapter: { ...adapter, origin: "https://provider.example" } }),
    /provider_not_qualified/,
  );
  assert.throws(
    () => create({ adapter: { ...adapter, controlledFixture: false } }),
    /provider_not_qualified/,
  );
  assert.throws(
    () => exact({ action: "status", eval: "document.cookie" }, ["action"]),
    /invalid_request/,
  );
});
test("presentation contract is explicit and detached from caller mutation", () => {
  assert.throws(
    () => create({ adapter: { ...adapter, presentation: undefined } }),
    /provider_not_qualified/,
  );
  const source = { ...adapter, playbackPaths: ["/player"] };
  const session = create({ adapter: source });
  source.playbackPaths.push("/login");
  assert.equal(session.safeURL(adapter.origin + "/login"), false);
});
test("one-use ticket bound to session and generation; expiry stays private", async () => {
  let now = 0;
  const a = create({ now: () => now }),
    b = create({ now: () => now });
  const t = await a.beginHandoff();
  assert.throws(() => b.claim(t.token), /handoff_invalid/);
  const grant = a.claim(t.token);
  assert.throws(() => a.claim(t.token), /handoff_invalid/);
  a.ownerValid(grant);
  a.suspend();
  assert.throws(() => a.ownerValid(grant), /owner_session_invalid/);
  const stale = await a.beginHandoff();
  now += 60001;
  assert.throws(() => a.claim(stale.token), /handoff_invalid/);
  assert.equal(a.mode, "private");
  const fresh = await a.beginHandoff();
  const owner = a.claim(fresh.token);
  now += 300001;
  assert.throws(() => a.ownerValid(owner), /owner_session_invalid/);
});
test("receiver must acknowledge the new private epoch before handoff", async () => {
  const a = create();
  const lease = a.receiverConnect();
  const pending = a.beginHandoff();
  setTimeout(() => a.receiverAck(lease, a.epoch - 1), 5);
  setTimeout(() => a.receiverAck(lease, a.epoch), 25);
  const t = await pending;
  assert.ok(t.token);
  assert.equal(a.receiverConnect(lease), lease);
  assert.throws(
    () => a.receiverConnect("another"),
    /receiver_already_connected/,
  );
});
test("handoff drains earlier controls and queued input is revoked before execution", async () => {
  const a = create();
  let release,
    completed = false;
  const work = a.enqueue(
    () =>
      new Promise((r) => {
        release = () => {
          completed = true;
          r();
        };
      }),
  );
  await new Promise((r) => setImmediate(r));
  let granted = false;
  const handoff = a.beginHandoff().then((x) => {
    granted = true;
    return x;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(granted, false);
  release();
  await work;
  const t = await handoff;
  assert.equal(completed, true);
  const key = a.claim(t.token);
  const input = a.privateInput(key, { action: "text", text: "synthetic" });
  a.suspend();
  await assert.rejects(input, /owner_session_invalid/);
});
test("vault encrypts scoped state, rejects corruption and forget removes only target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canvas-vault-test-"));
  try {
    const v = new PrivateVault(dir, randomBytes(32)),
      a = ["a", "p", "h"],
      b = ["b", "p", "h"],
      state = { cookies: [{ value: "synthetic-secret" }], origins: [] };
    await v.save(a, state);
    await v.save(b, state);
    assert.equal((await stat(v.path(a))).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.ok(
      !(await readFile(v.path(a))).includes(Buffer.from("synthetic-secret")),
    );
    assert.deepEqual(await v.load(a), state);
    await writeFile(v.path(a), Buffer.from("corrupt"));
    await assert.rejects(v.load(a), /vault_invalid/);
    await v.forget(a);
    assert.equal(await v.load(a), undefined);
    assert.deepEqual(await v.load(b), state);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("forget fences a delayed real vault commit, including after command timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "canvas-vault-race-"));
  try {
    const vault = new PrivateVault(dir, randomBytes(32)),
      a = create({ vault });
    let release, entered;
    const started = new Promise((r) => (entered = r)),
      commit = vault.commit.bind(vault);
    let first = true;
    vault.commit = (path, task) => {
      if (!first) return commit(path, task);
      first = false;
      entered();
      return new Promise((r) => {
        release = r;
      }).then(() => commit(path, task));
    };
    const work = a.enqueue(() =>
      vault.save(a.scope, { cookies: [{ value: "synthetic" }], origins: [] }),
    );
    await started;
    await assert.rejects(work, /control_timeout/);
    await a.forget();
    assert.equal(await vault.load(a.scope), undefined);
    release();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await vault.load(a.scope), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-ASCII capability comparisons reject without throwing", () => {
  assert.equal(equal("é".repeat(32), "a".repeat(32)), false);
});
