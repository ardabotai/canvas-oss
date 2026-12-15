// Synthetic active-payload forwarding, never a production endpoint.
import { fork } from "node:child_process";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem, loadavg } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
const moduleArg = process.argv.indexOf("--relay-module");
const { createDisplayRelay } = await import(
  moduleArg >= 0
    ? pathToFileURL(process.argv[moduleArg + 1]).href
    : new URL("../server.mjs", import.meta.url).href
);
const here = fileURLToPath(import.meta.url),
  secret = () => randomBytes(32).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.argv.includes("--child")) {
  let offset = 0;
  const eventLoop = monitorEventLoopDelay({ resolution: 10 });
  eventLoop.enable();
  const relay = createDisplayRelay({
    directory: process.argv.at(-1),
    now: () => Date.now() + offset,
    pollMS: 200,
  });
  await new Promise((r) => relay.server.listen(0, "127.0.0.1", r));
  process.send({ port: relay.server.address().port });
  process.on("message", async (m) => {
    if (m.action === "advance") offset += 60001;
    if (m.action === "reset") eventLoop.reset();
    if (m.action === "close") {
      await relay.close();
      process.send({ id: m.id, closed: true });
      process.disconnect();
      return;
    }
    process.send({
      id: m.id,
      cpu: process.cpuUsage(),
      memory: process.memoryUsage(),
      eventLoopDelayMs: {
        mean: Number.isFinite(eventLoop.mean) ? eventLoop.mean / 1e6 : null,
        p95: eventLoop.percentile(95) / 1e6,
        p99: eventLoop.percentile(99) / 1e6,
        max: eventLoop.max / 1e6,
      },
      relay: relay.metrics?.() ?? null,
    });
  });
} else {
  const output = process.argv[process.argv.indexOf("--out") + 1];
  const soak = process.argv.includes("--soak");
  const report = {
    scope:
      "synthetic loopback one publisher/one receiver per session; real HTTP payload forwarding, no media decoding/TLS/proxy/physical device",
    node: process.version,
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    totalMemoryBytes: totalmem(),
    durationMs: soak ? 120000 : 5000,
    soak,
    guards: { relayRssMiB: 256, clientRssMiB: 512, relayCpuOneCorePercent: 50, loadOneMinute: cpus().length * 0.75 },
    cases: [],
  };
  // The load guard below measures the runner's 1-minute load average, which
  // still carries earlier work (e.g. the test steps that precede this benchmark
  // in CI). Wait, bounded, for that to decay below half the guard before the
  // first case, so the guard measures this benchmark rather than step order.
  const settleTarget = cpus().length * 0.375;
  const settleStarted = Date.now();
  while (loadavg()[0] >= settleTarget && Date.now() - settleStarted < 120000) await sleep(1000);
  report.settle = { waitedMs: Date.now() - settleStarted, targetLoadOneMinute: settleTarget, loadOneMinute: loadavg()[0] };
  assert(loadavg()[0] < report.guards.loadOneMinute, "host stayed under load pressure before the isolated benchmark could start");
  for (const scenario of (soak ? [{ n: 64, kbps: 250 }, { n: 4, slow: true }] : [
    { n: 1 },
    { n: 4 },
    { n: 8 },
    { n: 16 },
    { n: 64, kbps: 250 },
    { n: 4, slow: true },
  ])) {
    const dir = mkdtempSync(join(tmpdir(), "canvas-relay-bench-"));
    const child = fork(
      here,
      [
        "--child",
        ...(moduleArg >= 0
          ? ["--relay-module", process.argv[moduleArg + 1]]
          : []),
        dir,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    let nextID = 0;
    const waiters = new Map();
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(Error("isolated relay startup timeout"));
      }, 10000);
      child.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once("message", (m) => {
        clearTimeout(timer);
        resolve(m.port);
      });
    });
    child.on("message", (m) => {
      const pending = waiters.get(m.id);
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolve(m);
        waiters.delete(m.id);
      }
    });
    child.on("exit", () => {
      for (const pending of waiters.values()) {
        clearTimeout(pending.timer);
        pending.reject(Error("isolated relay exited"));
      }
      waiters.clear();
    });
    const control = (action) =>
      new Promise((resolve, reject) => {
        const id = ++nextID;
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(Error("isolated relay control timeout"));
        }, 5000);
        waiters.set(id, { resolve, reject, timer });
        child.send({ id, action });
      });
    const base = `http://127.0.0.1:${port}`;
    const peers = [];
    const resources = [];
    const call = async (path, body = {}, token, headers = {}) => {
      const response = await fetch(base + "/display" + path, {
        method: "POST",
        signal: AbortSignal.timeout(5000),
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: "Bearer " + token } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
      });
      const value = await response.json();
      assert.equal(response.status, 200, `${path} status ${response.status}`);
      return value;
    };
    try {
      const grants = [];
      for (let i = 0; i < scenario.n; i++) {
        if (i > 0 && i % 10 === 0) await control("advance");
        const device = (await call("/register", { installationKey: secret() }))
          .result;
        const session = await call("/session", {}, device.deviceToken);
        const claim = (
          await call("/claim", {
            code: session.pairing.code,
            claimKey: secret(),
            computer: "synthetic benchmark",
          })
        ).result;
        grants.push({ device, claim, lease: secret() });
      }
      for (const grant of grants) {
        await call(
          "/host/open",
          { instance: grant.lease },
          grant.claim.hostToken,
        );
        await call("/host/ready", {}, grant.claim.hostToken, {
          "x-nova-host-lease": grant.lease,
        });
      }
      const connectPeer = async (i) => {
        const grant = grants[i],
          headers = { "x-nova-host-lease": grant.lease };
        const peer = {
          slow: scenario.slow && i === 0,
          sentBytes: 0,
          receivedBytes: 0,
          sentFrames: 0,
          receivedFrames: 0,
          gaps: 0,
          latency: [],
          errors: 0,
          last: 0,
          closed: false,
        };
        peers.push(peer);
        const viewer = request(
          base + "/display/media",
          { headers: { authorization: "Bearer " + grant.device.deviceToken } },
          (res) => {
            if (res.statusCode !== 200) {
              peer.errors++;
              res.resume();
              return;
            }
            if (peer.slow) {
              res.pause();
              return;
            }
            let pending = Buffer.alloc(0);
            res.on("data", (b) => {
              peer.receivedBytes += b.length;
              pending = pending.length ? Buffer.concat([pending, b]) : b;
              while (pending.length >= 16) {
                const size = pending.readUInt32BE(0);
                if (size > 65536 || size < 16)
                  throw Error("invalid synthetic frame");
                if (pending.length < size) break;
                const sequence = pending.readUInt32BE(4);
                peer.gaps += Math.max(0, sequence - peer.last - 1);
                peer.last = sequence;
                peer.receivedFrames++;
                if (peer.reconnectAt && reconnectMs === null) reconnectMs = Date.now() - peer.reconnectAt;
                peer.latency.push(
                  Math.max(0, Date.now() - pending.readDoubleBE(8)),
                );
                pending = pending.subarray(size);
              }
            });
            res.on("error", () => {
              if (!peer.closed) peer.errors++;
            });
          },
        );
        viewer.on("error", () => {
          if (!peer.closed) peer.errors++;
        });
        viewer.end();
        resources.push(viewer);
        const command = await (
          await fetch(base + "/display/host/next", {
            signal: AbortSignal.timeout(5000),
            headers: {
              authorization: "Bearer " + grant.claim.hostToken,
              ...headers,
            },
          })
        ).json();
        assert.equal(command.result.type, "stream");
        const upload = request(
          base + "/display/host/media",
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + grant.claim.hostToken,
              ...headers,
              "x-nova-stream-id": command.result.streamID,
              "content-type": "video/webm",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              peer.closedAt = Date.now();
              peer.closed = true;
            });
          },
        );
        upload.on("error", () => {
          if (!peer.closed) peer.errors++;
          peer.closedAt = Date.now();
          peer.closed = true;
        });
        upload.flushHeaders();
        resources.push(upload);
        peer.upload = upload;
        peer.viewer = viewer;
        return peer;
      };
      for (let i = 0; i < scenario.n; i++) await connectPeer(i);
      const before = await control("reset"),
        began = Date.now();
      let maxRss = before.memory.rss;
      // Slow fixture: 13 Mbps to paused peer + 3 healthy peers at1 Mbps =16 total.
      const initializePeer = (peer, now = began) => {
        peer.nextAt = now;
        peer.frameBytes = peer.slow ? 65536 : 4096;
        peer.kbps = peer.slow ? 13000 : scenario.kbps || 1000;
        peer.period = (peer.frameBytes * 8) / peer.kbps;
        peer.byteBudget = Math.floor((peer.kbps * (report.durationMs - (now - began))) / 8);
      };
      for (const peer of peers) initializePeer(peer);
      const samples = [];
      let previousSample = before, previousAt = began, reconnected = false, heartbeatAt = began;
      let reconnectMs = null;
      let tick = 0;
      while (Date.now() - began < report.durationMs) {
        for (const peer of peers) {
          if (
            peer.closed ||
            peer.upload.writableNeedDrain ||
            Date.now() < peer.nextAt ||
            peer.sentBytes + peer.frameBytes > peer.byteBudget
          )
            continue;
          peer.nextAt += peer.period;
          const frameBytes = peer.frameBytes,
            frame = Buffer.alloc(frameBytes);
          frame.writeUInt32BE(frameBytes, 0);
          frame.writeUInt32BE(++peer.sentFrames, 4);
          frame.writeDoubleBE(Date.now(), 8);
          peer.upload.write(frame);
          peer.sentBytes += frameBytes;
        }
        if (soak && Date.now() - heartbeatAt >= 20000) {
          for (const grant of grants) await call("/host/ready", {}, grant.claim.hostToken, { "x-nova-host-lease": grant.lease });
          heartbeatAt = Date.now();
        }
        if (soak && !reconnected && Date.now() - began >= report.durationMs / 2) {
          reconnected = true;
          const old = peers[1];
          old.closed = true;
          old.upload.end();
          await sleep(300);
          assert.equal(old.receivedBytes, old.sentBytes, "drain before intentional reconnect");
          old.viewer.destroy();
          await sleep(50);
          const reconnectAt = Date.now();
          const replacement = await connectPeer(1);
          initializePeer(replacement, Date.now());
          replacement.reconnectAt = reconnectAt;
        }
        tick++;
        if (tick % 30 === 0) {
          const sample = await control("sample");
          maxRss = Math.max(maxRss, sample.memory.rss);
          const at = Date.now();
          if (at - previousAt >= 1000) {
            const cpuPercent = ((sample.cpu.user - previousSample.cpu.user + sample.cpu.system - previousSample.cpu.system) / ((at - previousAt) * 1000)) * 100;
            const load = loadavg()[0];
            samples.push({ elapsedMs: at - began, rss: sample.memory.rss, cpuOneCorePercent: cpuPercent, loadOneMinute: load });
            assert(cpuPercent < 50, "stop isolated benchmark above 50% of one relay CPU core");
            assert(process.memoryUsage().rss < 512 * 1024 * 1024, "stop isolated benchmark above 512MiB client RSS");
            assert(load < cpus().length * 0.75, "stop isolated benchmark on host load pressure");
            previousSample = sample;
            previousAt = at;
          }
          assert(
            maxRss < 256 * 1024 * 1024,
            "stop isolated benchmark above256MiB relay RSS",
          );
        }
        await sleep(4);
      }
      for (const peer of peers) if (!peer.closed) peer.upload.end();
      await sleep(300);
      const after = await control("sample"),
        elapsedMs = Date.now() - began;
      const observations = peers.map(
        ({
          upload,
          viewer,
          reconnectAt,
          latency,
          nextAt,
          frameBytes,
          period,
          kbps,
          byteBudget,
          ...p
        }) => {
          latency.sort((a, b) => a - b);
          return {
            ...p,
            latencyMs: {
              p50: latency[Math.floor(latency.length * 0.5)] ?? null,
              p95: latency[Math.floor(latency.length * 0.95)] ?? null,
              max: latency.at(-1) ?? null,
            },
          };
        },
      );
      report.cases.push({
        connections: scenario.n,
        slowReceiver: !!scenario.slow,
        offeredMbps: scenario.slow
          ? 16
          : (scenario.n * (scenario.kbps || 1000)) / 1000,
        elapsedMs,
        reconnectFirstPayloadMs: reconnectMs,
        samples,
        cpuOneCorePercent:
          ((after.cpu.user -
            before.cpu.user +
            (after.cpu.system - before.cpu.system)) /
            (elapsedMs * 1000)) *
          100,
        rssBefore: before.memory.rss,
        rssAfter: after.memory.rss,
        peakSampledRss: Math.max(maxRss, after.memory.rss),
        eventLoopDelayMs: after.eventLoopDelayMs,
        relay: after.relay,
        peers: observations,
      });
      if (soak) assert.notEqual(reconnectMs, null, "intentional reconnect received a payload");
      if (scenario.slow) {
        const slowPeer = peers.find((p) => p.slow);
        assert(slowPeer.closed, "paused receiver must be disconnected");
        assert(slowPeer.closedAt - began < 30000, "paused receiver must disconnect within fixture bound (includes socket fill)");
      }
      for (const p of peers.filter((p) => !p.slow)) {
        assert(p.receivedFrames > 20);
        assert.equal(p.gaps, 0);
        assert.equal(p.errors, 0);
        assert.equal(p.receivedBytes, p.sentBytes);
      }
    } finally {
      for (const p of peers) p.closed = true;
      for (const r of resources) r.destroy();
      await control("close").catch(() => child.kill());
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (process.argv.includes("--out"))
    writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
