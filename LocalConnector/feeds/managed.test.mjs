import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  readFile,
  writeFile,
  readdir,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedFeed, jsonLoader, validateConfig, fail } from "./managed.mjs";
import { canvasPublisher, nativeControl } from "./native.mjs";
import { run } from "./run.mjs";
const config = () => ({
  id: "weather",
  componentID: "approved-board",
  componentVersion: 1,
  url: "https://weather.example/data",
  fields: { temperature: "/current/temperature" },
  intervalMs: 1000,
  staleAfterMs: 3000,
});
async function fixture(t, opts = {}) {
  const directory = await mkdtemp(join(tmpdir(), "canvas-feed-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = 10000;
  const delivered = [];
  const feed = new ManagedFeed({
    config: config(),
    cacheDirectory: directory,
    now: () => now,
    random: () => 0.5,
    load: async () => ({ data: { temperature: 12 }, observedAt: 10000 }),
    publish: async (d) => delivered.push(d),
    ...opts,
  });
  await feed.restore();
  return { feed, directory, delivered, time: (n) => (now = n) };
}
test("successful refresh caches only mapped data, stale transitions and restart is explicitly stale", async (t) => {
  const f = await fixture(t);
  await f.feed.tick();
  assert.equal(f.feed.status().status, "fresh");
  assert.equal(f.delivered.length, 1);
  assert.equal(f.delivered[0]._canvasFeed.delivery, undefined);
  assert.equal(f.feed.status().delivery, "delivered");
  const cached = JSON.parse(await readFile(join(f.directory, "weather.json")));
  assert.deepEqual(cached.data, { temperature: 12 });
  assert.equal(
    (await stat(join(f.directory, "weather.json"))).mode & 0o777,
    0o600,
  );
  f.time(14000);
  assert.equal(f.feed.status().status, "stale");
  const restored = new ManagedFeed({
    config: config(),
    cacheDirectory: f.directory,
    now: () => 14000,
  });
  await restored.restore();
  assert.equal(restored.status().status, "stale");
  assert.equal(restored.status().fetchedAt, 10000);
});
test("failure retains cache, bounded exponential backoff, stale notification and reconnection", async (t) => {
  let broken = false,
    calls = 0;
  const f = await fixture(t, {
    load: async () => {
      calls++;
      if (broken) throw Error("secret URL body");
      return { data: { temperature: calls }, observedAt: null };
    },
  });
  await f.feed.tick();
  broken = true;
  f.time(11000);
  await f.feed.tick();
  assert.equal(f.feed.status().status, "stale");
  assert.equal(f.feed.status().error, "fetch_failed");
  assert.equal(f.feed.status().nextAttemptAt, 13000);
  assert.equal(f.delivered[1].temperature, 1);
  f.time(12000);
  await f.feed.tick();
  assert.equal(calls, 2);
  assert.equal(f.delivered.length, 2);
  f.time(13000);
  await f.feed.tick();
  assert.equal(f.feed.status().nextAttemptAt, 17000);
  broken = false;
  f.time(17000);
  await f.feed.tick();
  assert.equal(f.feed.status().status, "fresh");
  assert.equal(f.feed.status().observationFreshness, "unknown");
  assert.equal(f.feed.status().failures, 0);
  assert(!JSON.stringify(f.feed.status()).includes("secret"));
});
test("unknown timestamp is unknown; known old observation remains stale on successful transport", async (t) => {
  const f = await fixture(t, {
    load: async () => ({ data: { temperature: 12 }, observedAt: 1 }),
  });
  await f.feed.tick();
  assert.equal(f.feed.status().status, "stale");
  assert.equal(f.feed.status().observationFreshness, "stale");
});
test("corrupt/incompatible/future cache is rejected and no data delivered", async (t) => {
  const f = await fixture(t);
  const path = join(f.directory, "weather.json");
  for (const value of [
    "{",
    JSON.stringify({ schema: 2 }),
    JSON.stringify({
      schema: 1,
      fingerprint: f.feed.fingerprint,
      fetchedAt: 99999,
      data: { temperature: 1 },
      observedAt: null,
    }),
  ]) {
    await writeFile(path, value);
    await f.feed.restore();
    assert.equal(f.feed.status().error, "invalid_cache");
    assert.equal(f.feed.value, null);
  }
});
test("single flight cancellation fences late completion and cleans pending work", async (t) => {
  let finish,
    calls = 0;
  const f = await fixture(t, {
    load: () => {
      calls++;
      return new Promise((r) => (finish = r));
    },
  });
  const first = f.feed.tick();
  assert.equal(f.feed.tick(), first);
  await f.feed.stop();
  finish({ data: { temperature: 1 } });
  await first;
  assert.equal(calls, 1);
  assert.equal(f.delivered.length, 0);
  assert.deepEqual(await readdir(f.directory), []);
  await f.feed.tick();
  assert.equal(calls, 1);
});
test("timeout is bounded even if an adapter ignores cancellation", async (t) => {
  const f = await fixture(t, {
    timeoutMs: 10,
    load: () => new Promise(() => {}),
  });
  await f.feed.tick();
  assert.equal(f.feed.status().error, "timeout");
  assert.equal(f.feed.status().failures, 1);
  await f.feed.stop();
});
test("delivery reconnect retries only after read reconciliation and respects component version", async () => {
  let applied = null,
    mutations = 0;
  const control = async (name, args) => {
    if (name === "get_canvas") return { revision: 2 };
    if (name === "read_component") return { version: 1, data: applied || {} };
    mutations++;
    applied = args.data;
    throw fail("unknown_outcome");
  };
  const publish = canvasPublisher(control, config()),
    data = { temperature: 1, _canvasFeed: { deliveryID: "sample" } };
  const signal = new AbortController().signal;
  await assert.rejects(publish(data, signal), { code: "unknown_outcome" });
  await publish(data, signal);
  assert.equal(mutations, 1);
  await assert.rejects(
    canvasPublisher(control, { ...config(), componentVersion: 2 })(
      data,
      signal,
    ),
    { code: "target_changed" },
  );
});
test("projection, no redirects, bounded bodies and credential suppression", async () => {
  let sent;
  const c = { ...config(), headersEnv: { Authorization: "WEATHER_AUTH" } };
  const make = (value) =>
    jsonLoader(c, {
      env: { WEATHER_AUTH: "Bearer private-secret" },
      fetcher: async (url, options) => {
        sent = options;
        return new Response(JSON.stringify(value));
      },
    });
  assert.deepEqual(
    await make({ current: { temperature: 12 }, token: "private-secret" })(
      new AbortController().signal,
    ),
    { data: { temperature: 12 }, observedAt: null },
  );
  assert.equal(sent.headers.Authorization, "Bearer private-secret");
  assert.equal(sent.redirect, "error");
  await assert.rejects(
    make({ current: { temperature: "private-secret" } })(
      new AbortController().signal,
    ),
    { code: "unsafe_data" },
  );
  await assert.rejects(
    make({ current: { temperature: { apiKey: "something" } } })(
      new AbortController().signal,
    ),
    { code: "unsafe_data" },
  );
  await assert.rejects(
    make({ current: { temperature: "x".repeat(270000) } })(
      new AbortController().signal,
    ),
    { code: "response_too_large" },
  );
  await assert.rejects(
    jsonLoader(c, { env: {} })(new AbortController().signal),
    { code: "credentials_unavailable" },
  );
});
test("escaped credentials in selected values and keys never reach cache or data delivery", async (t) => {
  for (const credential of ['ab"cd', "ab\\cd", 'ab"\\cd']) {
    for (const selected of [
      `echo: ${credential}`,
      { readings: [12, { label: `echo: ${credential}` }] },
      { [`label-${credential}`]: "otherwise safe" },
    ]) {
      const load = jsonLoader(
        { ...config(), headersEnv: { Authorization: "WEATHER_AUTH" } },
        {
          env: { WEATHER_AUTH: `Bearer ${credential}` },
          fetcher: async () =>
            new Response(
              JSON.stringify({ current: { temperature: selected } }),
            ),
        },
      );
      await assert.rejects(load(new AbortController().signal), {
        code: "unsafe_data",
      });
      const f = await fixture(t, { load });
      await f.feed.tick();
      assert.equal(f.feed.status().error, "unsafe_data");
      assert.equal(f.feed.value, null);
      assert.deepEqual(await readdir(f.directory), [], "no observation cached");
      assert.equal(f.delivered.length, 1);
      assert.deepEqual(Object.keys(f.delivered[0]), ["_canvasFeed"]);
      assert.equal(f.delivered[0]._canvasFeed.error, "unsafe_data");
    }
  }
});
test("newline credentials are rejected before fetching, caching or publishing observations", async (t) => {
  for (const credential of ["ab\ncd", "ab\rcd", "ab\r\ncd"]) {
    let fetched = false;
    const load = jsonLoader(
      { ...config(), headersEnv: { Authorization: "WEATHER_AUTH" } },
      {
        env: { WEATHER_AUTH: `Bearer ${credential}` },
        fetcher: async () => {
          fetched = true;
          return new Response(
            JSON.stringify({ current: { temperature: credential } }),
          );
        },
      },
    );
    const f = await fixture(t, { load });
    await f.feed.tick();
    assert.equal(fetched, false);
    assert.equal(f.feed.status().error, "credentials_unavailable");
    assert.equal(f.feed.value, null);
    assert.deepEqual(await readdir(f.directory), []);
    assert.deepEqual(Object.keys(f.delivered[0]), ["_canvasFeed"]);
    assert.equal(f.delivered[0]._canvasFeed.error, "credentials_unavailable");
  }
});
test("config rejects credential URLs, duplicate targets and unbounded policies", () => {
  assert.equal(
    validateConfig({ version: 1, feeds: [config()] }).feeds.length,
    1,
  );
  for (const f of [
    { url: "http://internal/data" },
    { url: "https://user:password@host/data" },
    { url: "https://host/data?token=secret" },
    { intervalMs: 1 },
    { fields: { token: "/token" } },
    { fields: { now: "/time" } },
  ])
    assert.throws(() =>
      validateConfig({ version: 1, feeds: [{ ...config(), ...f }] }),
    );
  assert.throws(() =>
    validateConfig({
      version: 1,
      feeds: [config(), { ...config(), id: "other" }],
    }),
  );
});
test("runner integration uses existing Canvas commands and writes sanitized scoped status", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "canvas-feed-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configFile = {
    version: 1,
    stateDirectory: join(directory, "native", "feeds"),
    nativeStateDirectory: join(directory, "native"),
    binary: "/unused/canvas",
    feeds: [config()],
  };
  const calls = [];
  let data;
  await run(configFile, {
    once: true,
    fetcher: async () => new Response('{"current":{"temperature":18}}'),
    control: async (name, args) => {
      calls.push(name);
      if (name === "get_canvas") return { revision: 1 };
      if (name === "read_component") return { version: 1, data: {} };
      assert.equal(args.expectedRevision, 1);
      assert.equal(args.merge, true);
      data = args.data;
      return { receipt: "paint" };
    },
  });
  assert.deepEqual(calls, [
    "get_canvas",
    "read_component",
    "set_component_data",
  ]);
  assert.equal(data.temperature, 18);
  const status = JSON.parse(
    await readFile(join(directory, "native/feeds/status.json")),
  );
  assert.equal(status.feeds[0].delivery, "delivered");
  assert.equal(status.feeds[0].observationFreshness, "unknown");
  assert(!JSON.stringify(status).includes("https:"));
  assert(!JSON.stringify(status).includes("temperature"));
  assert.equal(status.running, false);
  const { acquireLock } = await import("./lock.mjs");
  const release = await acquireLock(
    join(directory, "native/feeds/runner.lock"),
  );
  await release();
});
test("native adapter passes stdin JSON to isolated fake executable; malformed output stays private", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "canvas-feed-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, "canvas");
  await writeFile(
    binary,
    '#!/usr/bin/env node\nlet s="";process.stdin.on("data",b=>s+=b);process.stdin.on("end",()=>{const r=JSON.parse(s);console.log(JSON.stringify({ok:true,result:{name:r.name,state:process.env.NOVA_LOCAL_STATE_DIR}}));});\n',
    { mode: 0o700 },
  );
  const call = nativeControl({ binary, stateDirectory: dir });
  assert.deepEqual(await call("get_canvas", {}, new AbortController().signal), {
    name: "get_canvas",
    state: dir,
  });
  await writeFile(
    binary,
    '#!/usr/bin/env node\nconsole.log("secret provider body");\n',
    { mode: 0o700 },
  );
  await assert.rejects(call("get_canvas", {}, new AbortController().signal), {
    code: "delivery_failed",
  });
});
test("HTTP fixture verifies provider failures/reconnection and AbortSignal cleanup without live providers", async (t) => {
  const { createServer } = await import("node:http");
  let mode = "ok",
    requests = 0,
    aborted = false;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.headers.authorization, "Bearer fixture-only");
    if (mode === "hang") {
      req.on("close", () => {
        aborted = true;
      });
      return;
    }
    if (mode === "error") {
      res.writeHead(503);
      res.end("private provider details");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end('{"current":{"temperature":21},"private":"not selected"}');
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  const loader = jsonLoader(
    { ...config(), headersEnv: { Authorization: "FIXTURE_AUTH" } },
    {
      env: { FIXTURE_AUTH: "Bearer fixture-only" },
      fetcher: (_url, opts) =>
        fetch(`http://127.0.0.1:${server.address().port}`, opts),
    },
  );
  const f = await fixture(t, { load: loader, timeoutMs: 100 });
  await f.feed.tick();
  assert.equal(f.delivered[0].temperature, 21);
  mode = "error";
  f.time(11000);
  await f.feed.tick();
  assert.equal(f.feed.status().error, "provider_error");
  assert.equal(f.feed.status().status, "stale");
  mode = "ok";
  f.time(13000);
  await f.feed.tick();
  assert.equal(f.feed.status().status, "fresh");
  mode = "hang";
  f.time(14000);
  await f.feed.tick();
  assert.equal(f.feed.status().error, "timeout");
  await new Promise((r) => setTimeout(r, 20));
  assert(aborted);
  assert.equal(requests, 4);
});
test("delivery failure backs off separately from fetching and recovers cached data", async (t) => {
  let online = false,
    calls = 0;
  const f = await fixture(t, {
    publish: async () => {
      calls++;
      if (!online) throw fail("delivery_failed");
    },
  });
  await f.feed.tick();
  assert.equal(f.feed.status().delivery, "error");
  f.time(10500);
  await f.feed.tick();
  assert.equal(calls, 1);
  online = true;
  f.time(12000);
  await f.feed.tick();
  assert.equal(f.feed.status().delivery, "delivered");
  assert.equal(calls, 2);
});
test("OS lock excludes concurrent runners and is reusable after process crash", async (t) => {
  const { spawn } = await import("node:child_process");
  const { acquireLock } = await import("./lock.mjs");
  const dir = await mkdtemp(join(tmpdir(), "canvas-feed-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "runner.lock");
  const release = await acquireLock(path);
  await assert.rejects(acquireLock(path), {
    code: "feed_runner_already_locked",
  });
  await release();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {acquireLock} from ${JSON.stringify(new URL("./lock.mjs", import.meta.url).href)};await acquireLock(${JSON.stringify(path)});console.log('locked');setInterval(()=>{},1000);`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("error", reject);
    child.once("exit", () => reject(Error("child exited before lock")));
  });
  await assert.rejects(acquireLock(path), {
    code: "feed_runner_already_locked",
  });
  const exit = new Promise((r) => child.once("exit", r));
  child.kill("SIGKILL");
  await exit;
  const after = await acquireLock(path);
  await after();
});
test("runner abort cleans hanging fetch and writes stopped status before releasing lock", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "canvas-feed-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const abort = new AbortController();
  let started;
  const began = new Promise((r) => (started = r));
  const task = run(
    {
      version: 1,
      stateDirectory: join(directory, "feeds"),
      nativeStateDirectory: directory,
      binary: "/unused/canvas",
      feeds: [config()],
    },
    {
      signal: abort.signal,
      fetcher: async (_url, { signal }) => {
        started();
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(Error("stopped")), {
            once: true,
          }),
        );
      },
      control: async () => {
        throw Error("must not deliver");
      },
    },
  );
  await began;
  abort.abort();
  await task;
  const status = JSON.parse(
    await readFile(join(directory, "feeds/status.json")),
  );
  assert.equal(status.running, false);
  assert.equal(status.feeds[0].nextAttemptAt, null);
  const { acquireLock } = await import("./lock.mjs");
  const release = await acquireLock(join(directory, "feeds/runner.lock"));
  await release();
});

test("native cancellation terminates an unresponsive synthetic CLI child", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "canvas-feed-child-"));
  const pidFile = join(dir, "pid");
  const binary = join(dir, "canvas");
  let pid;
  t.after(async () => {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(
    binary,
    `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.on('SIGTERM',()=>{});process.stdin.resume();setInterval(()=>{},1000);\n`,
    { mode: 0o700 },
  );
  const abort = new AbortController();
  const task = nativeControl({ binary, stateDirectory: dir })(
    "set_component_data",
    {},
    abort.signal,
  );
  const expected = assert.rejects(task, { code: "unknown_outcome" });
  for (let i = 0; i < 100; i++) {
    try {
      pid = Number(await readFile(pidFile, "utf8"));
      break;
    } catch {}
    await new Promise((r) => setTimeout(r, 10));
  }
  assert(pid, "synthetic CLI started");
  abort.abort();
  await expected;
  await new Promise((r) => setTimeout(r, 1100));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  pid = null;
});
