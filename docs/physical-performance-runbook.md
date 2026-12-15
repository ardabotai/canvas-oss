# Dedicated receiver performance qualification — not run

This is a future test plan, not a record of physical-device results. It requires
an explicitly authorized **dedicated test receiver**, separate pairing/state,
and a non-production relay. Keep production displays, renderers,
installed apps and pairing state unchanged.

## Evidence to record before testing

Record the exact renderer/capture SHA, relay SHA, APK version/protocol, codec
identity reported by the receiver, Android build, model/SoC/RAM, usable viewport
and DPR, power/thermal state, network type/RTT/loss, and display refresh rate.
If any item is unavailable, record unknown. Save only sanitized synthetic-run
logs; pairing capabilities, tokens, URLs containing credentials, and user
screenshots must not enter the report.

Use the already installed matching APK on the dedicated receiver. Any APK
installation or pairing is a separate rollout action requiring authorization.
The benchmark source is a synthetic dashboard/animation/audio pattern, never
personal data. Use an isolated host state directory and test relay directory;
record their paths privately and do not reuse production identity.

## Bounded workload sequence

Start with one stream. After a short warmup, record 60 seconds each of the same
static-dashboard and animation fixtures at 1080p/30 fps and the explicit 5 fps
static profile (or the receiver's lower actual backing size). Include synthetic
audio in every case. Repeat in reverse order after cooling to a comparable
thermal state. Stop on decode errors, sustained thermal throttling, excessive
memory growth, or visible instability. Do not perform an unbounded saturation
search. Additional concurrency/load steps require a separately specified budget
and dedicated receiving hardware.

For each case, save per-second encoder, relay and receiver counters with their
own timestamps and generations. Receiver telemetry must distinguish actual
rendered video frames from input/decoded frames and intentional host throttling
from device drops. Record frame age, bitrate, CPU where observable, sampled
memory, errors and any unknown fields. Read-only ADB collection can be used only
for the explicitly selected test serial, for example:

```sh
adb -s TEST_SERIAL shell dumpsys meminfo local.skylight.novakiosk
adb -s TEST_SERIAL shell dumpsys thermalservice
```

Do not use blanket `adb`, force-stop, app-data clearing or global device commands.
These memory snapshots are not peaks. Collect a bounded process CPU trace using
the device's supported profiler if available, and name its sampling method.
Android/Media3 decoder counters are required before claiming physical decode
throughput or drops. Browser decoder numbers cannot substitute for them.

## End-to-end latency and recovery

Use the same visible source sequence/clock on the host and receiver. Film both
simultaneously with a high-speed camera, or use an instrumented test application
with a validated common monotonic clock and actual presentation timestamps.
Measure at least 100 identified frames and report p50, p95, worst case and timing
resolution. A one-sided receiver wall clock or `renderedFirstFrame` callback is
not glass-to-glass latency. Never add separately measured p95 stage latencies.

On this dedicated path only, test a bounded stream disconnect/reconnect and an
isolated host-browser crash/restart. Record outage duration, first successfully
decoded/rendered frame, first fresh observation, generation changes, preserved
approved component state and stale indication. Confirm no draft was restored.
For network-loss simulation, shape only the dedicated test process/interface or
proxy; never modify the production host's global routing/firewall. Confirm
cleanup releases test processes, sockets, browser profile and credentials.

## Report outcome

For every matrix cell provide pass/fail/not-run, raw counter deltas, observed
resolution/cadence, decoder identity, CPU/memory sampling scope, network
conditions and duration. Compare identical before/after versions/workloads.
A tested point is not a maximum. Establish an operating envelope only after
repeatable sustained tests at specified thermal/network conditions; until then,
physical receiver capacity, glass-to-glass latency and recovery remain unknown.
