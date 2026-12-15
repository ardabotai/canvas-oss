# Isolated performance matrix — 2026-10-26

These checks compare the capture source in the initial local snapshot of upstream
`ae2657d` with the changed source. They are bounded, single-stream measurements,
not a maximum-capacity claim. No live renderer, dashboard, provider, physical
frame, or production relay was contacted or changed.

## Reproduce

From the repository root with existing Node 22+, Playwright and Chromium:

```sh
node LocalConnector/host/tests/performance-matrix.mjs --seconds 5 --out /tmp/matrix-forward.json
node LocalConnector/host/tests/performance-matrix.mjs --seconds 5 --reverse --out /tmp/matrix-reverse.json
```

The default baseline is upstream `ae2657dca8664a6cb9e64cec4e7082fdf30aa48c`, not
the current working tree. In this task's source-only checkout, pass
`--baseline 7bbeec509aa96e8551a912b73add76c35af240ab` (the verified equivalent
source snapshot used for the recorded runs). `--baseline REF` can explicitly select another reference. The JSON
records the resolved commit and SHA-256 of each capture source. `--playwright DIR`
and `NOVA_HOST_CHROME` select existing runtimes. Each run has six bounded cases;
`--seconds` accepts 3–10 seconds. Cleanup closes the browser, source server,
synthetic audio, tracks, readers where supported, encoders and decoders.

The source is a 1920×1080 local canvas: a static weather-like dashboard or moving
geometry/background with continuous synthesized audio. Both redraw at
requestAnimationFrame cadence. A changing 128×16 binary frame-ID watermark is
included identically in all cases to associate a decoded picture with its exact
source draw time. Consequently "static" means static dashboard content with this
small instrumentation patch, not a zero-change/idle tab.

The production capture source drives the actual VP8/Opus WebCodecs encoders and
WebM muxer. A test-only encoder wrapper sends the same encoded chunks to actual
software-preferred WebCodecs decoders in the same disposable browser. Video
output is sampled for the watermark and closed; decoded audio is closed without
playback. This safely exercises decoder work without opening an Android app.
The decoder receives chunks before WebM transport: this does **not** measure
WebM demux, relay, WAN, Media3, Android hardware codecs, audio output, display
vsync or glass-to-glass latency.

## Measured environment and limits

- render-host: AMD Ryzen 5 9600X, 12 logical CPUs, 67,054,247,936 bytes RAM;
  Linux 7.2.8-9-omarchy, Chromium 153.0.8010.12.
- One disposable Chromium browser, one source/encoder/decoder page at a time;
  fixed 1080p and 30 fps capture, default animation or explicit 5 fps static cap.
- Two five-second samples per case, reversed second-run order. Shared host;
  builds/tests overlapped the first run. This is too short for thermal,
  steady-state capacity, leak slopes, reliability or statistically robust
  regression estimates. Hardware encoder/decoder use is not established.
- CPU is summed CDP process CPU-time deltas for browser processes present at both
  boundaries. One saturated logical CPU is 100%; the count includes the same
  browser's software decoder and source renderer. It is not encoder-only CPU.
  Main-thread busy percentage is separately in raw JSON. CPU sampling includes
  the short reconnect/cleanup stage; throughput covers only the timed interval.
- RSS is the sum of per-process Linux VmRSS at start/end. Shared pages can be
  counted multiple times. These samples are neither private-memory attribution
  nor peak memory. The benchmark Node process is excluded.

Raw forward and reverse reports:
[forward](verification/performance-matrix-2026-10-26.json),
[reverse](verification/performance-matrix-repeat-2026-10-26.json).
The forward report is retained in full, including its outlier.

## Before/after observations

The table shows the reversed run, after avoiding overlapping browser/build work.
Default profile comparisons have identical workload, source resolution, capture
cadence, audio, instrumentation and decoder policy. The new static profile is an
explicit fidelity/throughput tradeoff, not an equivalent 30 fps optimization.

| Workload | Source/profile | WebM Kbps | Captured / encoded / decoded frames | Queue drops / intentional skips | Browser CPU % | RSS after MiB | Draw→decoded p50 / p95 ms |
|---|---|---:|---|---|---:|---:|---|
| static-dashboard | baseline-animation | 528.3 | 150 / 150 / 150 | 0 / 0 | 46.4 | 1062.9 | 4.2 / 5.5 |
| static-dashboard | changed-animation | 529.2 | 150 / 149 / 149 | 0 / 1 | 48.5 | 1065.7 | 5.0 / 5.5 |
| static-dashboard | changed-static | 283.0 | 150 / 25 / 25 | 0 / 125 | 20.3 | 754.6 | 5.2 / 5.9 |
| animated | baseline-animation | 1804.1 | 150 / 150 / 150 | 0 / 0 | 58.8 | 987.6 | 5.8 / 6.2 |
| animated | changed-animation | 1839.5 | 150 / 150 / 150 | 0 / 0 | 59.2 | 1048.9 | 5.9 / 6.6 |
| animated | changed-static | 679.2 | 150 / 25 / 25 | 0 / 125 | 23.0 | 742.9 | 6.3 / 7.2 |

The reversed run shows no demonstrated default-profile latency improvement:
animated baseline/changed draw→decoded p95 was 6.2/6.6 ms; static content was
5.5/5.5 ms. Default-profile CPU and bandwidth were similar at this tested load.
The first forward animated baseline had 21 queue drops, 128 decoded frames,
528.1 ms encoder p95 and 562.3 ms draw→decoded p95 while overlapping host work.
The same baseline reversed case had zero drops and 6.2 ms draw→decoded p95.
This outlier is evidence of contention sensitivity, not proof of a code regression
or improvement; both reports remain available for review.

Against the changed default in the reverse sample, the static profile reduced
WebM bandwidth about 46.5% for the dashboard and 63.1% for animation; aggregate
browser CPU was 20.3% versus 48.5%, and 23.0% versus 59.2%, respectively. It did
so by encoding 25 of 150 captured frames (5 fps). Motion quality drops by design.
These CPU differences include less decoder work and cannot be assigned entirely
to capture/encoding. The consistent bandwidth tradeoff supports retaining static
as an explicit opt-in profile.

## Stage coverage and operating points

| Stage | What was measured | Observed result / limit |
|---|---|---|
| Source rendering | requestAnimationFrame draw cadence, source-ID timestamps, page main-thread busy | Reverse p95 draw interval 16.7–16.8 ms; source+codec main-thread work not separately attributed |
| Capture | Actual canvas MediaStreamTrackProcessor input frames and frame age | 150 captured frames per five-second reverse case; production Chrome tabCapture permissions/compositor path is covered by separate owned-host integration, not this canvas fixture |
| Video encoding | Actual VP8 input→output callback latency and queue drops | Reverse p95 2.3–3.2 ms; zero queue drops; default ~30 fps / static ~5 fps at tested 1080p |
| Audio encoding/decoding | Actual Opus encoded and decoded counts | Nonzero audio decode in every case, no decoder errors; no speaker playback, lip-sync or acoustic latency measured |
| Local software video decode | Chunk enqueue→decoded callback latency, decoded watermark | Reverse p95 1.6–2.8 ms; all counted encoded pictures decoded; safe browser decoder only, no Android capacity claim |
| Source→decoded callback | Exact watermark source draw→video output callback | Reverse p95 5.5–7.2 ms; excludes mux/relay/network/device presentation |
| Stream reconnect | Stop generation 1, start generation 2, stale stop for generation 1, first decoded output | All 12 cases recovered; 13.8–23.2 ms reverse first-decoded callback; decoder stream generation only, not a browser crash or network outage |
| Relay throughput/concurrency/backpressure | Separate child-process relay benchmark | See [relay performance](relay-performance.md); independent transport path, not combined with this codec latency |
| Full receiver/glass-to-glass | Dedicated test receiver required | **Not run / unknown**; use [physical runbook](physical-performance-runbook.md) |

The measured operating points are single-stream 1080p/30 fps and 1080p/5 fps on
this host. No saturation search was run, no sustainable maximum stream count was
determined, and no device limit is inferred from browser metrics. Full-path
latency cannot be obtained by adding independent stage percentiles.
