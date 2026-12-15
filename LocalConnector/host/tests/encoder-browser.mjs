// Developer smoke (not CI): run the shipped capture.js encoder in real
// Chromium on a synthetic canvas + WebAudio stream, exercise on-demand
// keyframes and bitrate changes, write the WebM, then demux it with the sink.
//
//   node LocalConnector/host/tests/encoder-browser.mjs \
//     --playwright Web/node_modules/@playwright/test --out /tmp/capture.webm
//
// Tab capture itself still needs the real host smoke; this covers WebCodecs,
// the muxer and the sink's demuxer end to end without a Cast receiver.
import { execFileSync } from "node:child_process";
import http from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const playwrightDir = path.resolve(arg("--playwright", "Web/node_modules/@playwright/test"));
const out = path.resolve(arg("--out", "capture-smoke.webm"));
const seconds = Number(arg("--seconds", "6"));
const { chromium } = await import(pathToFileURL(path.join(playwrightDir, "index.mjs")).href);
const source = readFileSync(new URL("../extension/capture.js", import.meta.url), "utf8");

const browser = await chromium.launch({
  executablePath: process.env.NOVA_HOST_CHROME || undefined,
  args: ["--autoplay-policy=no-user-gesture-required"],
});
try {
  const page = await browser.newPage();
  // WebCodecs needs a secure context; loopback HTTP is one.
  const server = http
    .createServer((_, res) => res.end("<!doctype html><canvas width=1920 height=1080></canvas>"))
    .listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  server.close();
  await page.addScriptTag({ content: source });
  const result = await page.evaluate(async (seconds) => {
    const canvas = document.querySelector("canvas");
    const g = canvas.getContext("2d");
    let frame = 0;
    const draw = () => {
      g.fillStyle = `hsl(${frame % 360} 60% 20%)`;
      g.fillRect(0, 0, 1920, 1080);
      g.fillStyle = "#fff";
      g.fillRect((frame * 17) % 1800, 400, 120, 120);
      g.font = "120px monospace";
      g.fillText(String(frame++), 80, 200);
      requestAnimationFrame(draw);
    };
    draw();
    const audio = new AudioContext({ sampleRate: 48000 });
    const tone = audio.createOscillator();
    tone.frequency.value = 880;
    const sinkNode = audio.createMediaStreamDestination();
    sinkNode.channelCount = 2;
    tone.connect(sinkNode);
    tone.start();
    const stream = new MediaStream([
      ...canvas.captureStream(30).getVideoTracks(),
      ...sinkNode.stream.getAudioTracks(),
    ]);
    const chunks = [];
    globalThis.deliverChunk = async ({ generation, data }) => {
      if (generation === 1) chunks.push(data);
    };
    globalThis.encodeStream(stream);
    globalThis.startRecording(1);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await sleep((seconds * 1000) / 3);
    const keyAccepted = globalThis.requestKeyFrame(1);
    const staleIgnored = globalThis.requestKeyFrame(2) === false;
    const bitrateAccepted = globalThis.setVideoBitrate(1, 3_000_000);
    await sleep((seconds * 1000) / 3);
    globalThis.setVideoBitrate(1, 50_000_000); // clamped to the ceiling
    await sleep((seconds * 1000) / 3);
    globalThis.stopRecording(1);
    await sleep(200);
    return {
      chunks,
      stats: globalThis.captureStats(),
      error: globalThis.captureError ?? null,
      keyAccepted,
      staleIgnored,
      bitrateAccepted,
    };
  }, seconds);
  const bytes = Buffer.concat(result.chunks.map((c) => Buffer.from(c, "base64")));
  writeFileSync(out, bytes);
  const demuxed = JSON.parse(
    execFileSync(
      "cargo",
      ["run", "-q", "--locked", "--manifest-path", new URL("../../cast-sink/Cargo.toml", import.meta.url).pathname, "--example", "demux-file", "--", out],
      { encoding: "utf8" },
    ),
  );
  const report = {
    bytes: bytes.length,
    stats: result.stats,
    error: result.error,
    keyAccepted: result.keyAccepted,
    staleIgnored: result.staleIgnored,
    bitrateAccepted: result.bitrateAccepted,
    demuxed,
  };
  console.log(JSON.stringify(report, null, 2));
  const ok =
    !result.error &&
    result.keyAccepted &&
    result.staleIgnored &&
    result.bitrateAccepted &&
    demuxed.end === "host_stream_ended" &&
    demuxed.config === "1920x1080 ch2" &&
    demuxed.video > seconds * 20 &&
    demuxed.audio > seconds * 40 &&
    // First keyframe + on-demand + post-reconfigure keyframes.
    demuxed.keyframes >= 2 &&
    result.stats.videoBitrate === 10_000_000;
  if (!ok) {
    console.error("encoder browser smoke FAILED");
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
