// Bounded local source -> canvas capture -> shipped VP8/Opus encoder -> software
// WebCodecs decoder. No relay, Android, production endpoint or physical display.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpus, totalmem, platform, release } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
const arg = (key, fallback) => {
  const i = process.argv.indexOf(key);
  return i < 0 ? fallback : process.argv[i + 1];
};
const seconds = Number(arg("--seconds", "5"));
assert(seconds >= 3 && seconds <= 10);
const reverse = process.argv.includes("--reverse");
const ref = arg("--baseline", "ae2657dca8664a6cb9e64cec4e7082fdf30aa48c");
assert(/^[A-Za-z0-9_./-]+$/.test(ref));
const capture = "LocalConnector/host/extension/capture.js";
const baseline = execFileSync("git", ["show", `${ref}:${capture}`], {
  encoding: "utf8",
});
const changed = readFileSync(capture, "utf8");
const { chromium } = await import(
  pathToFileURL(
    join(
      resolve(arg("--playwright", "Web/node_modules/@playwright/test")),
      "index.mjs",
    ),
  )
);
const server = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end('<!doctype html><canvas width="1920" height="1080"></canvas>');
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const report = {
  schema: 1,
  scope:
    "synthetic 1080p canvas capture + production WebCodecs encoder/muxer + same-browser software decoder callbacks; excludes relay, transport, Android, physical presentation",
  createdAt: new Date().toISOString(),
  secondsPerCase: seconds,
  order: reverse ? "reverse" : "forward",
  source: {
    baselineRef: ref,
    baselineCommit: execFileSync("git", ["rev-parse", ref], {
      encoding: "utf8",
    }).trim(),
    baselineSha256: createHash("sha256").update(baseline).digest("hex"),
    changedSha256: createHash("sha256").update(changed).digest("hex"),
  },
  host: {
    platform: platform(),
    kernel: release(),
    cpuModel: cpus()[0]?.model,
    logicalCPUs: cpus().length,
    memoryBytes: totalmem(),
  },
  results: [],
};
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.NOVA_HOST_CHROME || undefined,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  report.browser = browser.version();
  const browserCDP = await browser.newBrowserCDPSession();
  async function resources() {
    const { processInfo } = await browserCDP.send("SystemInfo.getProcessInfo");
    let rss = 0,
      available = true;
    for (const p of processInfo) {
      try {
        const s = readFileSync(`/proc/${p.id}/status`, "utf8");
        rss += Number(/^VmRSS:\s+(\d+)/m.exec(s)?.[1] || 0) * 1024;
      } catch {
        available = false;
      }
    }
    return {
      cpu: Object.fromEntries(processInfo.map((p) => [p.id, p.cpuTime])),
      rssBytes: available ? rss : null,
      processes: processInfo.length,
      at: performance.now(),
    };
  }
  const workloads = ["static-dashboard", "animated"],
    modes = ["baseline-animation", "changed-animation", "changed-static"];
  if (reverse) {
    workloads.reverse();
    modes.reverse();
  }
  for (const workload of workloads)
    for (const mode of modes) {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Performance.enable");
      await page.evaluate(() => {
        const NativeVideoEncoder = globalThis.VideoEncoder,
          NativeAudioEncoder = globalThis.AudioEncoder;
        const perf = (globalThis.bench = {
          generation: 1,
          draws: 0,
          drawTimes: new Map(),
          drawIntervals: [],
          encoded: 0,
          decoded: 0,
          audioDecoded: 0,
          encodeMs: [],
          decodeMs: [],
          drawToDecodeMs: [],
          decoderErrors: [],
          reconnectRequestedAt: null,
          reconnectDecodedMs: null,
          decoders: [],
          decodedAfterStop: 0,
        });
        const sampleCanvas = new OffscreenCanvas(128, 16),
          sample = sampleCanvas.getContext("2d", { willReadFrequently: true });
        globalThis.VideoEncoder = class extends NativeVideoEncoder {
          constructor(init) {
            const generation = perf.generation,
              submitted = new Map(),
              decodeSubmitted = new Map();
            const decoder = new VideoDecoder({
              output(frame) {
                const now = performance.now();
                if (generation === 1) {
                  perf.decoded++;
                  const queued = decodeSubmitted.get(frame.timestamp);
                  if (queued !== undefined) {
                    perf.decodeMs.push(now - queued);
                    decodeSubmitted.delete(frame.timestamp);
                  }
                  sample.drawImage(frame, 0, 0, 128, 16, 0, 0, 128, 16);
                  const pixels = sample.getImageData(0, 0, 128, 16).data;
                  let id = 0;
                  for (let bit = 0; bit < 16; bit++)
                    if (pixels[(8 * 128 + bit * 8 + 4) * 4] > 128)
                      id |= 1 << bit;
                  const drawn = perf.drawTimes.get(id);
                  if (drawn !== undefined)
                    perf.drawToDecodeMs.push(now - drawn);
                } else if (perf.reconnectDecodedMs === null)
                  perf.reconnectDecodedMs = now - perf.reconnectRequestedAt;
                frame.close();
              },
              error() {
                perf.decoderErrors.push("video_decoder_error");
              },
            });
            perf.decoders.push(decoder);
            super({
              output(chunk, metadata) {
                const now = performance.now();
                if (generation === 1) {
                  perf.encoded++;
                  const at = submitted.get(chunk.timestamp);
                  if (at !== undefined) {
                    perf.encodeMs.push(now - at);
                    submitted.delete(chunk.timestamp);
                  }
                }
                init.output(chunk, metadata);
                decodeSubmitted.set(chunk.timestamp, performance.now());
                decoder.decode(chunk);
              },
              error: init.error,
            });
            this.benchSubmitted = submitted;
            this.benchDecoder = decoder;
          }
          configure(config) {
            super.configure(config);
            this.benchDecoder.configure({
              codec: config.codec,
              codedWidth: config.width,
              codedHeight: config.height,
              hardwareAcceleration: "prefer-software",
              optimizeForLatency: true,
            });
          }
          encode(frame, options) {
            this.benchSubmitted.set(frame.timestamp, performance.now());
            return super.encode(frame, options);
          }
        };
        globalThis.AudioEncoder = class extends NativeAudioEncoder {
          constructor(init) {
            let configured = false;
            const generation = perf.generation;
            const decoder = new AudioDecoder({
              output(data) {
                if (generation === 1) perf.audioDecoded++;
                data.close();
              },
              error() {
                perf.decoderErrors.push("audio_decoder_error");
              },
            });
            perf.decoders.push(decoder);
            super({
              output(chunk, metadata) {
                init.output(chunk, metadata);
                if (metadata?.decoderConfig) {
                  decoder.configure(metadata.decoderConfig);
                  configured = true;
                }
                if (configured) decoder.decode(chunk);
              },
              error: init.error,
            });
          }
        };
      });
      await page.addScriptTag({
        content: mode.startsWith("baseline") ? baseline : changed,
      });
      const begin = await resources(),
        metricBefore = (await cdp.send("Performance.getMetrics")).metrics;
      const result = await page.evaluate(
        async ({ workload, mode, seconds }) => {
          const perf = globalThis.bench,
            canvas = document.querySelector("canvas"),
            g = canvas.getContext("2d");
          let raf,
            lastDraw = null;
          const draw = () => {
            const now = performance.now();
            if (lastDraw !== null) perf.drawIntervals.push(now - lastDraw);
            lastDraw = now;
            const frame = perf.draws++;
            g.fillStyle =
              workload === "animated"
                ? `hsl(${frame % 360} 60% 20%)`
                : "#18222c";
            g.fillRect(0, 0, 1920, 1080);
            g.fillStyle = "#fff";
            g.font = "72px monospace";
            g.fillText(
              workload === "animated"
                ? `frame ${frame}`
                : "21°C · clear · 12:00",
              80,
              150,
            );
            for (let row = 0; row < 4; row++) {
              g.font = "36px monospace";
              g.fillText(
                `forecast ${row + 1}:  ${21 + row}°C     12 km/h      20%`,
                80,
                300 + row * 120,
              );
            }
            g.fillRect(
              workload === "animated" ? (frame * 17) % 1800 : 80,
              900,
              120,
              100,
            );
            // Small timestamp watermark, identical cost in every scene/profile.
            const id = frame & 65535;
            perf.drawTimes.set(id, now);
            for (let bit = 0; bit < 16; bit++) {
              g.fillStyle = id & (1 << bit) ? "white" : "black";
              g.fillRect(bit * 8, 0, 8, 16);
            }
            raf = requestAnimationFrame(draw);
          };
          draw();
          const audio = new AudioContext({ sampleRate: 48000 }),
            tone = audio.createOscillator(),
            destination = audio.createMediaStreamDestination();
          tone.frequency.value = 440;
          tone.connect(destination);
          tone.start();
          await audio.resume();
          const stream = new MediaStream([
            ...canvas.captureStream(30).getVideoTracks(),
            ...destination.stream.getAudioTracks(),
          ]);
          let bytes = 0;
          globalThis.deliverChunk = async ({ generation, data }) => {
            if (generation === 1) bytes += atob(data).length;
          };
          encodeStream(stream);
          if (mode === "changed-static") assertProfile();
          function assertProfile() {
            if (!setStreamProfile("static")) throw Error("profile rejected");
          }
          const started = performance.now();
          startRecording(1);
          await new Promise((r) => setTimeout(r, seconds * 1000));
          const measuredMs = performance.now() - started,
            stats = captureStats(),
            captureError = globalThis.captureError ?? null;
          const snapshot = {
            draws: perf.draws,
            encoded: perf.encoded,
            decoded: perf.decoded,
            audioDecoded: perf.audioDecoded,
            drawIntervals: perf.drawIntervals.slice(),
            encodeMs: perf.encodeMs.slice(),
            decodeMs: perf.decodeMs.slice(),
            drawToDecodeMs: perf.drawToDecodeMs.slice(),
          };
          stopRecording(1);
          perf.generation = 2;
          perf.reconnectRequestedAt = performance.now();
          startRecording(2);
          stopRecording(1);
          const deadline = performance.now() + 1500;
          while (
            perf.reconnectDecodedMs === null &&
            performance.now() < deadline
          )
            await new Promise((r) => setTimeout(r, 10));
          stopRecording(2);
          if (globalThis.disposeCapture) await disposeCapture();
          stream.getTracks().forEach((t) => t.stop());
          cancelAnimationFrame(raf);
          tone.stop();
          await audio.close();
          for (const decoder of perf.decoders) {
            try {
              if (decoder.state !== "closed") decoder.close();
            } catch {}
          }
          const summary = (a) => {
            a.sort((x, y) => x - y);
            return {
              samples: a.length,
              p50: a.length ? a[Math.floor((a.length - 1) * 0.5)] : null,
              p95: a.length ? a[Math.floor((a.length - 1) * 0.95)] : null,
              max: a.length ? a[a.length - 1] : null,
            };
          };
          return {
            bytes,
            measuredMs,
            videoCaptured: stats.videoCaptured,
            videoEncoded: snapshot.encoded,
            videoDecoded: snapshot.decoded,
            audioEncoded: stats.audioEncoded,
            audioDecoded: snapshot.audioDecoded,
            queueDropped: stats.videoDropped,
            profileThrottled: stats.videoThrottled ?? 0,
            drawFrames: snapshot.draws,
            drawIntervalMs: summary(snapshot.drawIntervals),
            encodeCallbackMs: summary(snapshot.encodeMs),
            decodeCallbackMs: summary(snapshot.decodeMs),
            drawToDecodedCallbackMs: summary(snapshot.drawToDecodeMs),
            decoderErrors: perf.decoderErrors,
            captureError,
            reconnectToDecodedCallbackMs: perf.reconnectDecodedMs,
            lastCapturedFrameAgeMs:
              stats.lastVideoFrameAgeMs ??
              Math.max(0, stats.now - stats.lastVideoFrameAt),
          };
        },
        { workload, mode, seconds },
      );
      const end = await resources(),
        metricAfter = (await cdp.send("Performance.getMetrics")).metrics;
      const metric = (list, name) =>
        list.find((x) => x.name === name)?.value ?? null;
      const duration =
        metric(metricAfter, "Timestamp") - metric(metricBefore, "Timestamp");
      const cpuSeconds = Object.entries(end.cpu).reduce(
        (sum, [pid, time]) =>
          sum +
          (begin.cpu[pid] === undefined
            ? 0
            : Math.max(0, time - begin.cpu[pid])),
        0,
      );
      Object.assign(result, {
        workload,
        mode,
        bitsPerSecond: Math.round((result.bytes * 8000) / result.measuredMs),
        videoEncodedFps: (result.videoEncoded * 1000) / result.measuredMs,
        videoDecodedFps: (result.videoDecoded * 1000) / result.measuredMs,
        rendererMainThreadBusyPercent:
          ((metric(metricAfter, "TaskDuration") -
            metric(metricBefore, "TaskDuration")) /
            duration) *
          100,
        browserProcessCpuPercent:
          (cpuSeconds / ((end.at - begin.at) / 1000)) * 100,
        cpuMeasurementWallMs: end.at - begin.at,
        browserRSSBeforeBytes: begin.rssBytes,
        browserRSSAfterBytes: end.rssBytes,
        browserProcessCount: end.processes,
        jsHeapAfterBytes: metric(metricAfter, "JSHeapUsedSize"),
      });
      report.results.push(result);
      assert.equal(result.captureError, null);
      assert.equal(result.decoderErrors.length, 0);
      assert(result.videoDecoded > 0);
      assert(result.audioDecoded > 0);
      assert(result.drawToDecodedCallbackMs.samples > 0);
      assert(result.reconnectToDecodedCallbackMs !== null);
      console.error(
        `${mode} ${workload}: ${result.videoDecoded} decoded, ${Math.round(result.bitsPerSecond / 1000)} Kbps, draw→decode p95 ${result.drawToDecodedCallbackMs.p95.toFixed(1)} ms`,
      );
      await page.close();
    }
  report.notes = [
    "Same-browser software decoder sees encoded chunks before WebM transport; mux bytes are measured separately. No Android/relay/device presentation latency claimed.",
    "Static dashboard includes a 128x16 changing binary watermark for source-to-decoder latency; whole canvas redraws at requestAnimationFrame cadence in both workloads.",
    "CPU is summed CDP process CPU deltas for processes present before and after each case; one saturated logical CPU is 100%, worker/hardware attribution unavailable.",
    "RSS is summed Linux per-process VmRSS at start/end, double-counts shared pages, is not peak/private memory.",
    "CPU timing includes short reconnect and cleanup after measured interval. Warmup, decoder instrumentation and watermark readback overhead are included identically; order is fixed and sample count small.",
  ];
  const out = resolve(
    arg("--out", "docs/verification/performance-matrix-2026-10-26.json"),
  );
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(out);
} finally {
  await browser?.close();
  await new Promise((r) => server.close(r));
}
