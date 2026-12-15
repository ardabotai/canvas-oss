// Isolated real Chromium RTP encode/decode + authenticated relay signaling.
// No physical panel, TURN, WAN or production endpoints.
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { createDisplayRelay } from "../../../DisplayRelay/server.mjs";
const arg = (key, fallback) => {
  const i = process.argv.indexOf(key);
  return i < 0 ? fallback : process.argv[i + 1];
};
const { chromium } = await import(
  pathToFileURL(
    join(
      resolve(arg("--playwright", "Web/node_modules/@playwright/test")),
      "index.mjs",
    ),
  )
);
const secret = () => randomBytes(32).toString("base64url"),
  dir = mkdtempSync(join(tmpdir(), "canvas-rtc-e2e-"));
const relay = createDisplayRelay({
  directory: dir,
  webrtcEnabled: true,
  pollMS: 50,
});
const pageServer = createServer((req, res) =>
  res.end(
    '<!doctype html><canvas width="640" height="360"></canvas><video autoplay muted playsinline></video>',
  ),
);
await new Promise((r) => relay.server.listen(0, "127.0.0.1", r));
await new Promise((r) => pageServer.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + relay.server.address().port;
const call = async (path, body = {}, token, headers = {}) => {
  const response = await fetch(base + "/display" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const value = await response.json();
  assert.equal(response.status, 200, `${path}: ${value.error?.code}`);
  return value;
};
let browser, upload;
const watchdog = setTimeout(() => {
  upload?.destroy();
  browser?.close().catch(() => {});
  relay.server.closeAllConnections();
  pageServer.closeAllConnections();
}, 125000);
const results = {
  environment: {
    cpuModel: cpus()[0]?.model ?? null,
    logicalCPUs: cpus().length,
    totalMemoryBytes: totalmem(),
    platform: process.platform,
    node: process.version,
  },
  guards: {
    totalWallTimeDeadlineMs: 125000,
    chromiumRSSSampleCeilingBytes: 3 * 2 ** 30,
    nodeRSSSampleCeilingBytes: 512 * 2 ** 20,
    mediaObservationTotalMs: 80000,
    note: "RSS guards sampled at window boundaries, not continuous peak monitoring; total deadline closes owned browser and local sockets",
  },
  windowTargetMs: 10000,
  scope:
    "Synthetic local identical canvas/tone inputs through production RTC or WebM sender, local authenticated relay, Chromium streaming decode/render; not Android/WAN/TURN/physical presentation",
  cases: [],
};
try {
  const device = (await call("/register", { installationKey: secret() }))
    .result;
  const session = await call("/session", {}, device.deviceToken);
  const claim = (
    await call("/claim", {
      code: session.pairing.code,
      claimKey: secret(),
      computer: "isolated-rtc-fixture",
    })
  ).result;
  const lease = secret(),
    headers = { "x-nova-host-lease": lease };
  const host = (path, body = {}) =>
      call("/host" + path, body, claim.hostToken, headers),
    peer = (path, body = {}) =>
      call(
        path,
        path === "/rtc/open" ? { generation: claim.generation, ...body } : body,
        device.deviceToken,
      );
  await call("/host/open", { instance: lease }, claim.hostToken);
  await host("/ready", { rtcCapable: true });
  browser = await chromium.launch({
    executablePath: process.env.NOVA_HOST_CHROME || undefined,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  results.browser = browser.version();
  const sender = await browser.newPage(),
    receiver = await browser.newPage();
  for (const page of [sender, receiver])
    await page.goto("http://127.0.0.1:" + pageServer.address().port);
  await sender.addScriptTag({
    content: readFileSync(
      new URL("../extension/rtc.js", import.meta.url),
      "utf8",
    ),
  });
  await sender.addScriptTag({
    content: readFileSync(
      new URL("../extension/capture.js", import.meta.url),
      "utf8",
    ),
  });
  await sender.evaluate(() => {
    const canvas = document.querySelector("canvas"),
      ctx = canvas.getContext("2d");
    let frame = 0;
    globalThis.workload = "static";
    globalThis.drawTimer = setInterval(() => {
      ctx.fillStyle =
        workload === "static" ? "#224466" : `hsl(${frame % 360} 50% 25%)`;
      ctx.fillRect(0, 0, 640, 360);
      ctx.fillStyle = "white";
      ctx.font = "48px sans-serif";
      ctx.fillText(
        workload === "static" ? "Canvas 21°C" : String(frame),
        30,
        90,
      );
      frame++;
    }, 33);
    globalThis.audio = new AudioContext();
    const tone = audio.createOscillator(),
      sink = audio.createMediaStreamDestination();
    tone.frequency.value = 440;
    tone.connect(sink);
    tone.start();
    WIDTH = 640;
    HEIGHT = 360;
    globalThis.fixtureStream = new MediaStream([
      ...canvas.captureStream(30).getVideoTracks(),
      ...sink.stream.getAudioTracks(),
    ]);
    encodeStream(fixtureStream);
    setStreamProfile("animation");
  });
  await receiver.goto(base);
  await receiver.setContent("<video autoplay muted playsinline></video>");
  const rpc = (command) => sender.evaluate((c) => rtcCommand(c), command);

  const cdp = await browser.newBrowserCDPSession();
  async function resources() {
    const p = (await cdp.send("SystemInfo.getProcessInfo")).processInfo;
    let rss = 0,
      known = 0;
    for (const v of p) {
      try {
        const m = readFileSync(`/proc/${v.id}/status`, "utf8").match(
          /^VmRSS:\s+(\d+) kB$/m,
        );
        if (m) {
          rss += Number(m[1]) * 1024;
          known++;
        }
      } catch {}
    }
    assert(rss < 3 * 2 ** 30, "Chromium sample resource guard");
    assert(
      process.memoryUsage().rss < 512 * 2 ** 20,
      "Node sample resource guard",
    );
    return {
      cpuSeconds: p.reduce((n, v) => n + v.cpuTime, 0),
      rssBytes: known ? rss : null,
      processCount: p.length,
    };
  }
  const quantile = (a, q) =>
    a.length
      ? a.slice().sort((x, y) => x - y)[Math.floor((a.length - 1) * q)]
      : null;
  async function observation() {
    return receiver.evaluate(async () => {
      const v = document.querySelector("video"),
        q = v.getVideoPlaybackQuality();
      let rtpBytes = null,
        decoded = null,
        audioPackets = null;
      if (globalThis.pc) {
        rtpBytes = 0;
        for (const r of (await pc.getStats()).values()) {
          if (r.type === "inbound-rtp") {
            rtpBytes += r.bytesReceived || 0;
            if (r.kind === "video") decoded = r.framesDecoded;
            if (r.kind === "audio") audioPackets = r.packetsReceived;
          }
        }
      }
      return {
        renderCallbacks: frames,
        framesDecoded: decoded,
        totalVideoFrames: q.totalVideoFrames,
        droppedVideoFrames: q.droppedVideoFrames,
        rtpBytesReceived: rtpBytes,
        httpBytesReceived: globalThis.httpBytes ?? null,
        audioPackets,
        firstFrameAt,
        intervals: intervals.slice(),
        streamError: globalThis.streamError ?? null,
      };
    });
  }
  await sender.exposeFunction("relayChunk", (value) => {
    if (upload && !upload.destroyed)
      upload.write(Buffer.from(value.data, "base64"));
  });
  async function run(workload, transport, run) {
    await sender.evaluate((w) => {
      globalThis.workload = w;
      setStreamProfile("animation");
    }, workload);
    const began = Date.now();
    let id,
      generation = run * 10 + (workload === "static" ? 1 : 2);
    if (transport === "webrtc") {
      id = (await peer("/rtc/open")).result.rtcID;
      assert.equal((await host("/rtc/poll")).result.type, "rtc_offer");
      const offer = await rpc({ action: "offer", rtcID: id });
      assert(offer.ok, offer.error);
      await host("/rtc/offer", { rtcID: id, sdp: offer.sdp });
      const incoming = (await peer("/rtc/poll", { rtcID: id })).result;
      const answer = await receiver.evaluate(async (sdp) => {
        globalThis.frames = 0;
        globalThis.firstFrameAt = null;
        globalThis.pc = new RTCPeerConnection({ iceServers: [] });
        const stream = new MediaStream(),
          video = document.querySelector("video");
        video.srcObject = stream;
        globalThis.intervals = [];
        let previous = null;
        const frame = () => {
          if (previous !== null) intervals.push(performance.now() - previous);
          previous = performance.now();
          frames++;
          firstFrameAt ??= Date.now();
          globalThis.frameCallback = video.requestVideoFrameCallback(frame);
        };
        globalThis.frameCallback = video.requestVideoFrameCallback(frame);
        globalThis.rxAudio = new AudioContext();
        globalThis.analyser = rxAudio.createAnalyser();
        analyser.fftSize = 512;
        const silent = rxAudio.createGain();
        silent.gain.value = 0;
        analyser.connect(silent);
        silent.connect(rxAudio.destination);
        pc.ontrack = (e) => {
          stream.addTrack(e.track);
          if (e.track.kind === "audio")
            rxAudio
              .createMediaStreamSource(new MediaStream([e.track]))
              .connect(analyser);
        };
        await pc.setRemoteDescription({ type: "offer", sdp });
        await pc.setLocalDescription(await pc.createAnswer());
        await new Promise((resolve) => {
          if (pc.iceGatheringState === "complete") return resolve();
          const timer = setTimeout(done, 3000);
          function done() {
            clearTimeout(timer);
            pc.removeEventListener("icegatheringstatechange", changed);
            resolve();
          }
          function changed() {
            if (pc.iceGatheringState === "complete") done();
          }
          pc.addEventListener("icegatheringstatechange", changed);
        });
        return pc.localDescription.sdp;
      }, incoming.sdp);

      await peer("/rtc/answer", { rtcID: id, sdp: answer });
      const signal = (await host("/rtc/poll")).result;
      assert.equal(signal.type, "rtc_answer");
      assert((await rpc({ action: "answer", rtcID: id, sdp: signal.sdp })).ok);
    } else {
      await receiver.route(base + "/display/media", (route) =>
        route.continue({
          headers: {
            ...route.request().headers(),
            authorization: "Bearer " + device.deviceToken,
          },
        }),
      );
      await receiver.evaluate((url) => {
        globalThis.pc = null;
        globalThis.httpBytes = null;
        globalThis.frames = 0;
        globalThis.firstFrameAt = null;
        globalThis.intervals = [];
        globalThis.streamError = null;
        const video = document.querySelector("video");
        video.srcObject = null;
        video.src = url;
        video.onerror = () =>
          (globalThis.streamError = "video_decode_" + video.error?.code);
        let previous = null;
        const frame = () => {
          if (previous !== null) intervals.push(performance.now() - previous);
          previous = performance.now();
          frames++;
          firstFrameAt ??= Date.now();
          globalThis.frameCallback = video.requestVideoFrameCallback(frame);
        };
        globalThis.frameCallback = video.requestVideoFrameCallback(frame);
        video.play().catch(() => {});
      }, base + "/display/media");
      const command = await (
        await fetch(base + "/display/host/next", {
          signal: AbortSignal.timeout(5000),
          headers: { authorization: "Bearer " + claim.hostToken, ...headers },
        })
      ).json();
      assert.equal(command.result.type, "stream");
      upload = request(
        base + "/display/host/media",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + claim.hostToken,
            ...headers,
            "x-nova-stream-id": command.result.streamID,
            "content-type": "video/webm",
          },
        },
        (res) => res.resume(),
      );
      upload.on("error", () => {});
      upload.flushHeaders();
      await sender.evaluate((g) => {
        globalThis.deliverChunk = relayChunk;
        startRecording(g);
      }, generation);
    }
    await receiver.waitForFunction(
      () => frames >= 5 || globalThis.streamError,
      null,
      { timeout: 12000 },
    );
    const first = await observation();
    assert.equal(first.streamError, null);
    await receiver.evaluate(() => (intervals = []));
    const resourceBefore = await resources(),
      nodeBefore = process.cpuUsage(),
      nodeRssBefore = process.memoryUsage().rss,
      relayBefore = relay.metrics().bytesForwarded;
    const sentBefore =
      transport === "webrtc"
        ? (await rpc({ action: "stats", rtcID: id })).stats.bytesSent
        : null;
    const started = performance.now();
    await new Promise((r) => setTimeout(r, 10000));
    const elapsedMs = performance.now() - started;
    const end = await observation(),
      resourceAfter = await resources(),
      nodeCPU = process.cpuUsage(nodeBefore);
    const outgoingMediaBytes =
      transport === "webrtc"
        ? (await rpc({ action: "stats", rtcID: id })).stats.bytesSent -
          sentBefore
        : relay.metrics().bytesForwarded - relayBefore;
    const relayMediaBytes = relay.metrics().bytesForwarded - relayBefore;
    assert(end.renderCallbacks > first.renderCallbacks);
    assert.equal(end.streamError, null);
    if (transport === "webrtc") assert.equal(relayMediaBytes, 0);
    results.cases.push({
      run,
      workload,
      transport,
      elapsedMs,
      startupToFirstFrameMs: first.firstFrameAt - began,
      outgoingMediaBytes,
      outgoingScope:
        transport === "webrtc"
          ? "outbound RTP payload getStats (excludes RTP/UDP/IP overhead)"
          : "WebM bytes forwarded by relay (includes container; excludes HTTP/TCP overhead)",
      relayMediaBytes,
      receiveBytes:
        transport === "webrtc"
          ? end.rtpBytesReceived - first.rtpBytesReceived
          : null,
      renderCallbacks: end.renderCallbacks - first.renderCallbacks,
      decodedFrames:
        transport === "webrtc" ? end.framesDecoded - first.framesDecoded : null,
      totalVideoFrames: end.totalVideoFrames - first.totalVideoFrames,
      droppedVideoFrames: end.droppedVideoFrames - first.droppedVideoFrames,
      audioPackets:
        transport === "webrtc" ? end.audioPackets - first.audioPackets : null,
      frameCallbackIntervalMs: {
        p50: quantile(end.intervals, 0.5),
        p95: quantile(end.intervals, 0.95),
        max: end.intervals.length ? Math.max(...end.intervals) : null,
      },
      browserCPUPercentOneCore:
        ((resourceAfter.cpuSeconds - resourceBefore.cpuSeconds) * 100000) /
        elapsedMs,
      browserRSSStartBytes: resourceBefore.rssBytes,
      browserRSSEndBytes: resourceAfter.rssBytes,
      browserProcessCount: resourceAfter.processCount,
      nodeRelayAndHarnessCPUPercentOneCore:
        (nodeCPU.user + nodeCPU.system) / elapsedMs / 10,
      nodeRelayAndHarnessRSSStartBytes: nodeRssBefore,
      nodeRelayAndHarnessRSSEndBytes: process.memoryUsage().rss,
    });
    if (transport === "webrtc") {
      await peer("/rtc/close", { rtcID: id, reason: "closed" });
      await host("/rtc/poll");
      await rpc({ action: "stop", rtcID: id });
      await receiver.evaluate(async () => {
        pc.close();
        globalThis.pc = null;
        await rxAudio.close();
        document.querySelector("video").srcObject = null;
      });
    } else {
      await sender.evaluate((g) => stopRecording(g), generation);
      upload.end();
      upload = null;
      await receiver.evaluate(() => {
        const v = document.querySelector("video");
        v.pause();
        v.removeAttribute("src");
        v.load();
      });
      await receiver.unroute(base + "/display/media");
    }
    await receiver.evaluate(() =>
      document.querySelector("video").cancelVideoFrameCallback(frameCallback),
    );
    await new Promise((r) => setTimeout(r, 250));
  }
  for (const round of [1, 2])
    for (const workload of ["static", "animated"])
      for (const transport of round === 1
        ? ["webrtc", "https"]
        : ["https", "webrtc"])
        await run(workload, transport, round);
  results.methodology = {
    profile:
      "same animation profile ceilings30fps/10Mbps for both transports; static/animated visual input differs, same440Hz audio",
    window:
      "10seconds after >=5 rendered callbacks, two rounds with reversed transport order",
    resources:
      "Chromium CDP SystemInfo CPU cumulative deltas summed across processes, includes BOTH sender+receiver browser and GPU; Linux RSS sum may double-count shared pages; Node resources combine relay+test harness including uploads; not isolated production relay CPU",
    latency:
      "startup includes signaling/gathering and first receiver callback; callback intervals show playback cadence, not source-to-display latency; RTT not used",
    network:
      "loopback HTTP, no TLS/WAN/TURN/Android/physical device; direct bytes are RTP payload, HTTPS bytes are WebM including container; signaling/protocol overhead excluded",
    https:
      "native progressive video URL demux with test-only Authorization header injection; production encoder and relay; Chromium demux differs from Android ExoPlayer; receiver HTTP byte counter unknown; MediaSource rejected unknown-size live WebM during initial attempt",
  };
  for (const c of results.cases) {
    c.relayBytesPerDeviceHour = (c.relayMediaBytes / c.elapsedMs) * 3600000;
    c.hypothetical720hEgressGiB = (c.relayBytesPerDeviceHour * 720) / 2 ** 30;
    c.hypothetical720hCostUSDAt001PerGiB = c.hypothetical720hEgressGiB * 0.01;
  }
  await sender.evaluate(async () => {
    clearInterval(drawTimer);
    await disposeCapture();
    await audio.close();
  });
  const output = arg("--out", null);
  if (output) writeFileSync(output, JSON.stringify(results, null, 2) + "\n");
  console.log(JSON.stringify(results, null, 2));
} finally {
  clearTimeout(watchdog);
  upload?.destroy();
  await browser?.close();
  await relay.close();
  await new Promise((r) => pageServer.close(r));
  rmSync(dir, { recursive: true, force: true });
}
