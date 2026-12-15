# Isolated RTC versus HTTPS comparison

`comparison.json` contains eight matched 10-second observation windows: static dashboard and animation, each with a 440 Hz audio tone, over RTC and HTTPS. Two rounds reverse transport order. The source is the same 640×360 canvas stream, and both transports use the production capture code with the same animation profile ceilings (30 fps, 10 Mbps). Profile ceilings are not measured bandwidth.

The relay, Chromium sender and receiver run locally. HTTP is plaintext loopback: this excludes production TLS, Internet routing, TURN, Android/ExoPlayer and physical presentation. No production service or device is involved. Startup includes signaling/gathering and time to the first browser frame callback. Frame callback intervals describe receiver cadence; neither callback intervals nor candidate RTT measure source-to-physical-display latency.

RTC uses production `createRtcSender` and authenticated relay signaling. HTTPS uses the production WebM encoder, native Node streaming POST, production relay and Chromium's progressive video URL decoder; a test-only route supplies the synthetic device credential. The HTTP receiver streams and decodes while upload continues. Its byte counter is unavailable, so relay forwarded bytes are used for egress. An initial attempt to append this live WebM into browser MediaSource failed with `mse_append_error`; the encoder was not changed, and that attempt is not a passing comparison.

Counters have different boundaries: RTC `outbound-rtp.bytesSent` excludes RTP/UDP/IP overhead; HTTPS forwarded bytes include WebM container bytes but exclude HTTP/TCP overhead. Relay media forwarding is zero for successful direct sessions. This does **not** mean signaling traffic or host network use is zero.

Chromium CPU deltas cover **both sender and receiver**, browser and GPU processes returned by CDP `SystemInfo.getProcessInfo`; percentages are relative to one CPU core. RSS sums those Linux processes and can double-count shared pages. Node CPU/RSS combine **relay plus benchmark harness**, including the upload bridge. Neither is isolated production renderer/relay utilization. RSS is sampled at window boundaries, not a peak. Workload/transport order is reversed to reduce, not eliminate, warm-up/order effects. Two samples per cell do not establish a capacity limit or confidence interval.

The artifact extrapolates measured relay media bytes per device-hour and then 720 hours. Cost uses an explicitly hypothetical **$0.01/GiB**, before allowances, with 1 GiB = 2³⁰ bytes. It excludes signaling, protocol overhead, machine cost, minimums and other traffic. These are arithmetic projections of short synthetic samples, not a DigitalOcean quote or production forecast.

Reproduce from repository root with a built browser environment:

```sh
NOVA_HOST_CHROME=/path/to/chrome node LocalConnector/host/tests/rtc-benchmark.mjs \
  --playwright /path/to/playwright-package \
  --out docs/verification/webrtc/comparison.json
```

Only temporary profiles, credentials and loopback ports are used and removed afterward. The measured media windows total 80 seconds.

## Observed results

Arithmetic means of the two 10-second windows per cell (Chromium 153.0.8010.12):

| Input | Transport | Host media kB/s¹ | Relay media kB/s | First frame ms | Frame callbacks/s | Browser CPU² | Node CPU³ |
|---|---|---:|---:|---:|---:|---:|---:|
| Static + audio | RTC | 34.59 | 0 | 191 | 25.35 | 10.50% | 0.10% |
| Static + audio | HTTPS | 18.88 | 18.88 | 3,260 | 15.85 | 8.35% | 1.67% |
| Animated + audio | RTC | 58.92 | 0 | 218 | 24.75 | 11.95% | 0.04% |
| Animated + audio | HTTPS | 48.26 | 48.26 | 3,095 | 15.95 | 10.55% | 1.74% |

¹ Decimal kB; different counter boundaries described above. ² Entire sender+receiver Chromium process group. ³ Relay+harness combined. CPU percentages use one core as 100%.

The same input/profile ceilings produced **different output cadence**: roughly 25 versus 16 rendered callbacks/s. RTC therefore did not demonstrate lower host bandwidth or lower combined browser CPU at equivalent output quality. All windows reported zero video-element dropped frames, which does not establish zero source/encoder/network drops. Browser summed RSS boundary samples were approximately 1.34–1.37 GB; Node approximately 160–173 MB. Reused processes and order effects prevent assigning those totals to one transport in isolation.

Successful direct sessions forwarded zero media through the relay. At the sampled HTTPS rates, a device-hour projects to roughly 68.0 MB static or 173.7 MB animated; 720 hours projects to **45.58 GiB / $0.456** static or **116.50 GiB / $1.165** animated under the stated hypothetical price. Direct **media-forwarding-only** projections are zero; signaling and infrastructure still cost resources. This is not a monthly bill estimate.

Observed RTC callback p95 intervals were approximately 72–74 ms, versus about 67 ms for HTTPS. The faster RTC startup in loopback is not a measured WAN or physical display latency benefit. The progressive HTTPS decoder buffered about three seconds before its first callback in this fixture; Android buffering can differ.

Host inventory: AMD Ryzen 5 9600X (6 cores, 12 logical CPUs), 67,054,247,936 bytes total system memory, Linux, Node v26.8.1. This inventory describes the measurement machine, not a proposed DigitalOcean instance.

The completed run used eight finite 10-second windows and 12-second first-frame deadlines. Subsequent harness hardening adds a 125-second overall watchdog that closes the owned browser and loopback sockets; authenticated HTTP calls are capped at five seconds. Boundary resource guards reject summed Chromium RSS ≥3 GiB or Node RSS ≥512 MiB. These are sample guards, not continuous peak limits. Cleanup destroys any outstanding upload, closes owned browser/relay/page server, and removes the temporary profile directory on failure or success. These added guards were syntax-checked after measurement; the recorded data was not rerun or relabeled as testing those guards.
