import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildFixture, loadCaptureTesting } from "./mux-fixture.mjs";

const fixtureURL = new URL("../../cast-sink/tests/fixtures/webcodecs-mux.webm", import.meta.url);

test("muxer output matches the fixture the Rust sink demuxes", () => {
  // Regenerate with: node LocalConnector/host/tests/mux-fixture.mjs --write <fixture>
  assert.deepEqual(Buffer.from(buildFixture()), readFileSync(fixtureURL));
});

test("OpusHead is RFC 7845 mapping family 0", () => {
  const { opusHead } = loadCaptureTesting();
  const head = opusHead(2, 312);
  assert.equal(head.length, 19);
  assert.equal(new TextDecoder().decode(head.subarray(0, 8)), "OpusHead");
  assert.equal(head[8], 1);
  assert.equal(head[9], 2);
  assert.equal(head[10] | (head[11] << 8), 312);
  assert.equal(head[18], 0);
});

test("encoder OpusHead is used only when it matches the channel layout", () => {
  const { opusHead, opusHeadFrom } = loadCaptureTesting();
  const encoder = opusHead(2, 120);
  assert.deepEqual([...opusHeadFrom(encoder.buffer, 2)], [...encoder]);
  // Mismatched channels or a non-OpusHead description falls back to our own.
  assert.equal(opusHeadFrom(encoder.buffer, 1)[9], 1);
  assert.equal(opusHeadFrom(new Uint8Array(4), 2)[9], 2);
  assert.equal(opusHeadFrom(undefined, 2)[10], 0);
});

test("pre-header blocks are bounded and never written before the header", () => {
  const { LiveWebmMuxer } = loadCaptureTesting();
  const writes = [];
  const muxer = new LiveWebmMuxer((part) => writes.push(part));
  for (let i = 0; i < 300; i++) muxer.block(1, i, i === 0, new Uint8Array([1]));
  assert.equal(writes.length, 0);
  assert.equal(muxer.pending.length, 256);
});

test("track clocks align different origins by minimum observed latency", () => {
  const { trackClock } = loadCaptureTesting();
  // Video timestamps start near 0; audio uses an unrelated origin (+1000 s).
  const video = trackClock(0, 2000);
  const audio = trackClock(0, 2000);
  // Same capture instants; callbacks arrive with jittery latency (ms).
  const capture = [100, 133, 166, 200, 233];
  const videoLatency = [40, 12, 25, 10, 30];
  const audioLatency = [15, 9, 30, 11, 20];
  capture.forEach((t, i) => {
    video.observe(t * 1000, t + videoLatency[i]);
    audio.observe((t + 1_000_000) * 1000, t + audioLatency[i]);
  });
  // Both map a capture instant to (instant + min latency): skew = 10 - 9 ms.
  assert.equal(video.map(200_000), 210);
  assert.equal(audio.map((200 + 1_000_000) * 1000), 209);
  // Frozen after calibration: a later lower-latency sample is ignored.
  video.observe(5000 * 1000, 5000 + 1);
  assert.equal(video.map(200_000), 210);
});


test("thin display stream retains aspect and stays within the encoder ceiling", () => {
  const {streamSize}=loadCaptureTesting();
  for(const [w,h,expectedW,expectedH] of [[1280,720,1280,720],[1200,900,1200,900],[1080,1872,624,1080],[3840,2160,1920,1080]]){
    const actual=streamSize({suggestedBackingStore:{width:w,height:h}});
    assert.equal(actual.width,expectedW);assert.equal(actual.height,expectedH);
  }
  assert.throws(()=>streamSize({suggestedBackingStore:{width:0,height:1080}}));
});
