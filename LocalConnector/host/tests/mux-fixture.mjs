// Builds the cross-language muxer fixture from the shipped capture.js muxer.
// The Rust sink demuxes the same bytes (cast-sink/tests/media.rs), pinning
// both ends of the host → sink WebM contract without Chrome or hardware.
import { readFileSync } from "node:fs";
import vm from "node:vm";

export function loadCaptureTesting() {
  const source = readFileSync(new URL("../extension/capture.js", import.meta.url), "utf8");
  const context = { TextEncoder, TextDecoder, DataView, Uint8Array, ArrayBuffer, Math };
  context.globalThis = context;
  vm.runInNewContext(source, context);
  return context.__novaCaptureTesting;
}

// Container-level fixture: VP8 keyframe/delta access units with a valid VP8
// keyframe start code, and 20 ms Opus TOC packets. Not decodable media.
export function buildFixture() {
  const { LiveWebmMuxer, opusHead } = loadCaptureTesting();
  const parts = [];
  const muxer = new LiveWebmMuxer((part) => parts.push(Uint8Array.from(part)));
  const vp8Key = Uint8Array.from([0x10, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x07, 0x38, 0x04]);
  const vp8Delta = Uint8Array.from([0x11, 0, 0, 0xaa]);
  const opus = Uint8Array.from([0xfc, 0xff, 0xfe]); // config 31 (20 ms), code 0
  // Video before the header: must be buffered until the first Opus output.
  muxer.block(1, 3, true, vp8Key);
  muxer.start({ channels: 2, opusHead: opusHead(2, 312), codecDelayNs: 6_500_000 });
  for (let i = 0; i < 6; i++) muxer.block(2, 5 + i * 20, true, opus);
  muxer.block(1, 36, false, vp8Delta);
  // Duplicate timestamp is bumped to stay strictly monotonic.
  muxer.block(1, 36, false, vp8Delta);
  // > MAX_CLUSTER_MS gap opens a new cluster without a keyframe.
  muxer.block(1, 5_200, false, vp8Delta);
  muxer.block(2, 5_201, true, opus);
  // On-demand keyframe always opens a new cluster.
  muxer.block(1, 5_233, true, vp8Key);
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

if (process.argv[2] === "--write") {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.argv[3], buildFixture());
}
