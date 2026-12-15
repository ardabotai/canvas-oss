# DisplayRelay concurrency and performance

Canvas runs rendering and encoding on the selected rendering computer. The
DigitalOcean-hosted forwarding service carries the Android path as **HTTPS
WebM**, from host `POST /display/host/media` to device `GET /display/media`.
VP8 video and Opus audio are already encoded by Chrome; the relay does not render,
transcode or decode. Control traffic uses HTTP and long polling, not WebSockets.
There is one authenticated publisher and one receiver per media session. There
is no broadcast/fan-out implementation or claimed fan-out capacity.

## Changes and resource bounds

Forwarding retains the existing direct Node Buffer write path: no base64, JSON,
media parsing, concatenation or extra per-chunk copies are added. A small owned
forwarder now centralizes end/error/cancel/drain cleanup. In the old implementation,
a backpressure deadline could survive reset/disconnection and invoke
`closeMedia(session)` after a new stream was admitted. Every new forwarder owns
and clears its drain deadline/listener; old completion callbacks cannot close a
replacement. Tests exercise this race and cleanup.

Backpressure pauses only the affected upload until its response drains. A
consumer that stays blocked for two seconds is disconnected; arbitrary bytes are
never dropped from WebM. The fresh reconnection starts a new stream/header via
the existing protocol. Each forwarder accepts at most256 KiB of application
response buffering, with a 256 KiB input-chunk bound. The response's normal lower
high-water mark usually pauses the upload much earlier. These bounds exclude
Node socket buffers, kernel TCP buffers and reverse-proxy/TLS buffering.

A separate `NOVA_DISPLAY_MEDIA_CAPACITY` bounds **active media pairs, including
viewers waiting for a host upload**. The default is 64. Excess new viewers get503
`media_capacity`; cancellation/end/revocation releases admission exactly once.
This is an admission safeguard, not a claim that any DigitalOcean instance can
carry 64 peak-bitrate streams. Registered-device capacity, bounded control queues,
operation limits and HTTP socket limits are separate concerns. No production
setting was changed. Tune the deployment limit only after measuring that actual
instance, representative stream bitrates, TLS/proxy behavior and sustained load.

The existing authenticated agent status includes per-stream `forwarding`:
bytes/chunks accepted into the response, pauses, bounded-buffer high water and
last-chunk age. These are forwarding observations, not delivered/decoded frames.
There is no new unauthenticated metrics endpoint. The in-process relay factory's
aggregate `metrics()` is used by isolated tests and the benchmark.

## Benchmark and measured envelope

```sh
node --test DisplayRelay/test/*.test.mjs
node DisplayRelay/bench/forwarding.mjs --out /tmp/relay-after.json
# Longer, bounded 2 x 120-second run, with heartbeat and mid-case reconnect:
node DisplayRelay/bench/forwarding.mjs --soak --out /tmp/relay-soak-after.json
# Optional identical comparison against a saved local baseline server module:
node DisplayRelay/bench/forwarding.mjs --relay-module /tmp/baseline-server.mjs --out /tmp/relay-before.json
```

The script creates a fresh child **relay process** per case and uses the real
register/session/claim/host-open/ready/next and media endpoints with temporary
credentials/state on ephemeral 127.0.0.1 ports. Its injectable fixture clock advances
during setup to respect registration limits; product limits stay unchanged.
Publishers send timestamped, sequenced media-sized synthetic binary records under
`video/webm`; they are not decodable WebM. Receivers check payload continuity and
record same-machine send-to-receive age. Separate client work is excluded from
relay CPU/RSS. Relay CPU is process user+system time normalized to one core;
RSS includes its Node runtime. Event-loop histograms use 10 ms resolution, so an
ordinary idle value is approximately 10 ms. This is not a microsecond scheduler
measurement. Peak RSS is sampled, not a continuous allocator high-water mark.

Cases run for five seconds of offered traffic plus a short drain:
1/4/8/16 pairs at 1 Mbps each,64 pairs at 250 Kbps each, and a slow-client case with
one paused 13 Mbps receiver plus three healthy 1 Mbps receivers. Exact byte budgets
cap each case at 16 Mbps aggregate over its offered-traffic window; whole-record
rounding makes actual totals slightly smaller. A256 MiB sampled relay-RSS guard
aborts the local harness rather than escalating load. All processes/sockets and
temporary state are closed after each case. CI runs this same bounded workload
and retains its report; it does not enforce machine-specific speed thresholds.

Measured on render-host: AMD Ryzen 5 9600X 6-Core Processor, 12 logical CPUs, Node v26.8.1. Baseline is reviewed main `ae2657d`; changed is this local implementation.

| Active pairs / workload | Offered Mbps | Baseline / changed relay CPU, one core | Baseline / changed peak RSS MiB | Changed worst-peer p95 / max payload age ms | Changed loop p99 ms |
| ----------------------- | -----------: | -------------------------------------: | ------------------------------: | ------------------------------------------: | ------------------: |
| 1 / healthy             |            1 |                          0.62% / 0.71% |                   70.18 / 69.86 |                                       1 / 1 |               10.75 |
| 4 / healthy             |            4 |                          0.86% / 0.86% |                   72.88 / 73.16 |                                       1 / 1 |               11.11 |
| 8 / healthy             |            8 |                          0.91% / 0.94% |                   73.76 / 73.30 |                                       1 / 1 |               11.11 |
| 16 / healthy            |           16 |                          1.09% / 1.08% |                   79.14 / 79.36 |                                       1 / 1 |               11.12 |
| 64 / healthy            |           16 |                          1.30% / 1.37% |                   85.34 / 85.45 |                                       2 / 2 |               11.13 |
| 4 / one paused receiver |           16 |                          1.24% / 1.03% |                   74.20 / 74.88 |                                       1 / 1 |               11.13 |

The 64-pair case is 128 active media HTTP connections and delivered 38 synthetic records per receiver. The changed slow-reader case recorded 42 backpressure pauses and 1 timeout disconnect; its healthy peers had zero missing records/errors.

Raw reports: `docs/verification/relay-baseline-2026-10-26.json` and `docs/verification/relay-bounded-2026-10-26.json`.

The comparison is a short, unreplicated local observation. It does **not** justify
a speedup claim: CPU and scheduling differences at this load are within ordinary
run-to-run noise. The concrete gains are generation-safe cleanup, bounded
admission/buffering and useful measurements without introducing payload copies.
Healthy streams had no missing test records or receive errors, and received all
bytes offered. The deliberately paused receiver was disconnected on backpressure;
its three healthy peers continued normally. No physical display, decoder,
production network, TLS termination, DigitalOcean vCPU throttling, proxy buffering,
packet loss, long-duration stability, registration storm or peak 10 Mbps-per-stream
workload was measured. Neither decoded frame drops nor glass-to-glass latency can
be derived from these results.

## Runtime recommendation

Retain Node's asynchronous HTTP streaming implementation for now. The measured
active-stream workload leaves substantial CPU headroom on this test host, and
backpressure works independently per consumer. Rewriting the forwarding loop
would not remove the bandwidth, TLS, proxy, socket-buffer or egress-volume costs.
Per-connection CPU/RSS from this shared-process test must not be extrapolated
linearly into a maximum connection count; the runtime baseline and GC are shared.

Go's streaming HTTP and Rust's asynchronous HTTP stacks are reasonable alternatives
if a representative DigitalOcean benchmark demonstrates unacceptable event-loop
stalls, CPU utilization or memory at the required sustained bitrate. A migration
must preserve authentication roles, lease/generation fencing, control ordering,
reconnection headers, deadlines and cancellation semantics, while adding a new
build/runtime maintenance burden. There is currently no evidence that this cost
would improve the tested envelope. First measure the chosen production-size
instance in a separate staging environment, including its actual reverse proxy
and TLS, and select admission from that evidence. This task did not deploy or
load-test production.

## Longer local soak harness

`--soak` runs two 120-second offered-traffic cases in fresh loopback child processes: 64 healthy pairs at 250 Kbps each, then one paused 13 Mbps receiver plus three healthy 1 Mbps receivers. Both cap offered load at 16 Mbps aggregate. Every host renews its protocol heartbeat every 20 seconds. Halfway through each case, a healthy receiver drains its accepted bytes, disconnects and reconnects under the same authenticated session. The harness measures first payload after reconnect and checks continuity for every healthy connection generation.

The harness samples relay memory/CPU and host load about once per second. It aborts above 256 MiB relay RSS, 512 MiB benchmark-client RSS, 50% of one relay CPU core over a sample interval, or one-minute host load above 75% of logical CPU count. These conservative local-test caps are not product defaults or a production admission formula. CPU captures relay work separately from synthetic clients. Payload-age arrays are retained in the client only for percentile calculation. A stopped-on-pressure run is a failed/incomplete experiment, not capacity evidence.

Run baseline and changed versions sequentially with identical arguments; do not run against production. Initial five-second evidence remains in the table above; longer results are separately reported so differing durations are not conflated.

## Matched 120-second soak results, 2026-10-26

Baseline and changed were each run sequentially with `--soak` (two 120-second cases per version, eight minutes total offered duration). Same render-host hardware/runtime as above. Prior disconnected/interrupted attempts produced no complete report and are excluded. The corrected harness uses 20-second host heartbeats; without these a longer test would exercise lease expiration instead of sustained forwarding. No competing benchmark ran; host load stayed low and no resource guard fired.

| Workload | Baseline / changed CPU, one core | Baseline / changed sampled peak RSS MiB | Healthy received Mbps, both | Worst-peer p95 / maximum age ms, both | Baseline / changed reconnect setup→payload ms |
|---|---:|---:|---:|---:|---:|
| 64 pairs, 250 Kbps each | 0.809% / 0.819% | 89.81 / 89.47 | 15.950 | 1 / 2 | 7 / 7 |
| One paused + three healthy | 0.443% / 0.465% | 78.93 / 79.05 | 2.990 | 1 / 1 | 5 / 6 |

Changed 64-pair RSS was 78.49 MiB before and 85.20 MiB after (baseline 78.38→85.36). This short interval does not establish a leak or long-duration stability. Maximum sampled changed CPU was 2.46% of one core. Event-loop p99 was 11.13 ms healthy and 11.29 ms slow case at 10 ms histogram resolution. Healthy streams had zero gaps/errors and received all sent bytes. Changed relay ended with zero active media admissions; peak admissions were 64/4. The slow case recorded 38 backpressure pauses and one timeout disconnect, counted as one expected relay media error; no healthy receiver errors occurred. Its maximum observed application writable buffer was 65,537 bytes.

**Interpretation:** 16 Mbps is an offered average ceiling, not an instantaneous burst-rate guarantee. The slow receiver disconnects early; the remaining slow-case traffic is approximately 3 Mbps for most of the two minutes. This exercises one slow-client incident and continued healthy traffic, not repeated stalled-client churn or sustained 16 Mbps in that case. Reconnect timing starts after a deliberate 300 ms drain plus 50 ms delay. That block pauses all publishers; the reported record age excludes this pause because timestamps are assigned at creation afterward. Reconnect setup latency is not outage duration. The original 120-second runs recorded closure but not its timestamp; a subsequent harness assertion now requires slow-peer closure within 30 seconds including socket-fill time, and a non-null reconnect measurement.

Raw samples: [baseline](verification/relay-soak-baseline-2026-10-26.json), [changed](verification/relay-soak-changed-2026-10-26.json). Both include per-second CPU/RSS/load samples, cumulative byte counts and per-generation peer observations. Measurements show no demonstrated speedup; retain Node subject to separate representative TLS/proxy/staging and longer capacity validation. No production or physical-device results are implied.


## Borrowable network admission and proxy trust

Media capacity is still a resource bound, not an account entitlement. Anonymous
registration and pairing tokens cannot identify independent customers. Admission
therefore groups concurrent receiver requests by observed IPv4 address or IPv6
/64 (including canonical IPv4-mapped IPv6). Pending viewers count too.

An uncontended network/NAT may borrow the whole pool. At capacity, a new request
may reclaim the newest slot from the largest represented network only when that
network has more than the requester's current count plus one. Authentication,
host readiness and queue bounds are checked before reclamation. Otherwise the
request receives `media_capacity`. Reclaimed streams reconnect through the
existing protocol; generation-fenced cleanup prevents a late close from tearing
down their replacement. `mediaPreempted` counts these fair-share disconnections.

By default, the relay uses the TCP socket address and ignores
`X-Nova-Client-IP`, including for existing rate limits. `trustProxy: true`
(`NOVA_DISPLAY_TRUST_PROXY=true`) is an explicit **private-ingress contract**:
all externally reachable requests must pass through an ingress that replaces
that header with the actual TCP peer address, never a client header. The
checked-in production Compose opts in because it publishes no relay port and
places the relay on `nova_control`; both `CanvasDeploy/Caddyfile.fragment` and
the direct Caddy configuration overwrite the header using
`{http.request.remote.host}`. Do not publish the relay port or attach untrusted
containers to that network with this option enabled. A missing forwarded header
falls back to the actual socket address; malformed/list addresses are rejected.
No deployed configuration was changed by this patch.

Regression coverage uses 64 genuinely self-registered/claimed media publishers
from one loopback source address, then a separately observed source. The latter
receives a slot, the first network's newest stream is reclaimed, retry cannot
reclaim the legitimate stream, and the initial NAT can use all idle capacity.
It also exercises pending-viewer fairness, cancellation/replacement cleanup,
header spoofing, IPv4/IPv6 normalization and a proxy fixture that overwrites
attacker headers. These are isolated correctness tests, not additional capacity
measurements.

This is network fairness, **not authenticated account fairness**. Different
customers behind one NAT share a principal; a distributed attacker with many
networks can obtain multiple shares. It does not resolve the pre-existing
anonymous registration-record capacity limit or provide paid/reserved capacity.
Those guarantees require a separate non-self-issued entitlement/admission design.

The direct-first WebRTC branch applies the same observed-network admission rule
to its separate bounded RTC signaling-session pool, including negotiating and
reported-connected attempts. The authenticated device open route supplies the
observed principal; SDP, self-issued device IDs and reported decoder statistics
cannot choose it. Reclamation queues a generation-scoped `rtc_stop` for the
sender and invalidates old signaling; existing client fallback/reconnection
handles it. `rtcPreempted` counts reclamations. The RTC fairness regression
fills 64 authenticated/self-claimed attempts, reports them connected, and admits
a distinct actual loopback source while rejecting spoofed headers and donor
retry. This proves signaling admission, not physical WebRTC decode or network
capacity. An uncooperative direct peer can ignore signaling teardown; once
media bypasses the relay, the relay cannot forcibly terminate that peer's network
traffic. This does not consume relay media bandwidth or retain its signaling slot.
