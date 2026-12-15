# Cloudflare relay feasibility — evaluation only

Reviewed 2026-10-26 against the current local Canvas changes and official vendor
documentation. **Keep the current relay pending an isolated proof of concept and
account-specific confirmation.** Workers + Durable Objects is worth evaluating
for bandwidth economics; moving the existing container to Cloudflare Containers
is a different cost proposition. This review creates no resources, credentials,
DNS changes, deployments or protocol changes. No Cloudflare runtime measurements
or direct WebRTC success rates were obtained.

## Current contract to preserve

[DisplayRelay/server.mjs](../DisplayRelay/server.mjs) implements one authenticated
host upload per authenticated device download. A device `GET /display/media`
creates a stream ID; a queued host command starts `POST /display/host/media`
containing continuous VP8/Opus WebM. Host bearer credentials, host lease, stream
ID and session generation must all match. A second viewer or duplicate upload
is rejected. Media has `Cache-Control: no-store`. This is a private live stream,
not a cacheable video catalogue or multi-viewer broadcast.

The native [upload function](../LocalConnector/cli/src/display.rs) streams its
owned local IPC socket into a request body without an overall duration timeout.
Android's [Media3 receiver](../LocalConnector/android-receiver/app/src/main/java/local/skylight/novakiosk/ThinReceiverActivity.java)
reconnects after EOF/errors; each connection needs a fresh WebM header. The
[forwarder](../DisplayRelay/forwarding.mjs) preserves original bytes, bounds
buffering, pauses the uploader on backpressure and disconnects stalled peers.
Pairing/revocation state is durable; active queues, leases and media rendezvous
are process-local. Replacing this with stateless edge request handlers alone
would lose the shared rendezvous and fencing semantics.

## Separate the three Cloudflare choices

| Choice | Fit and economics |
| --- | --- |
| Workers Standard + Durable Objects | Rewrite the relay's runtime/state layer. Potentially removes a separately metered bandwidth line; CPU, requests, object duration and storage still count. |
| Cloudflare Containers | Closer runtime fit for Node, but still requires routing/persistence integration. Egress is metered, in addition to compute and associated Workers/DO usage. |
| CDN proxy in front of the existing relay | Keeps origin media transfer and the origin bill. These private `no-store` streams offer no shared cache savings. This is not equivalent to moving forwarding into Workers. |

Workers Paid has a $5/account monthly minimum; Standard includes 10 million
requests and 30 million CPU-ms, then $0.30/million requests and $0.02/million
CPU-ms. Its published pricing says no additional egress/bandwidth charges, and
no duration charge for HTTP Workers. These are shared account allowances; the
actual account/enterprise agreement is uninspected. Thus zero separate egress
price does not mean a free sustained relay. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)

Containers explicitly charge North America/Europe egress at $0.025/GB beyond
1 TB/month; other listed regions are $0.04 or $0.05/GB beyond 500 GB. Compute
includes provisioned memory/disk and active CPU. Published additional rates are
$0.0000025/GiB-second memory, $0.000020/vCPU-second and $0.00000007/GB-second disk,
with included usage; Workers and Durable Objects are billed too. Do not apply
Workers' egress statement to Containers. [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/)

## Proposed Workers/DO shape, not an implemented port

A Worker would authenticate and route both roles to **one Durable Object per
display**, with bounded per-device state. The DO would join the waiting device
response and matching host body, maintaining the current single-viewer rule,
lease/generation fencing and revocation. Credentials must remain outside authored
pages and logs. Persistent metadata would move from the JSON file to DO storage;
media bytes must never be persisted. Credential-preserving migration and rollback
need a separate reviewed design, not export during this evaluation.

Use streaming APIs and cancellation propagation rather than accumulating bodies.
Workers' Streams API specifically supports incremental processing within its
128 MB memory limit. Cloudflare also documents a DO-to-Worker streaming response
with cancellation. These establish available primitives, **not validation of
our two-request, indefinite upload/download rendezvous**. [Workers Streams](https://developers.cloudflare.com/workers/runtime-apis/streams/),
[DO ReadableStream example](https://developers.cloudflare.com/durable-objects/examples/readable-stream/)

The immediate incompatibility is upload size: documented request-body caps are
100 MB on Free/Pro zones, 200 MB Business, and up to 5 GB self-serve Enterprise.
Workers Paid does not select the zone's upload limit. Response bodies have no
enforced size cap; HTTP duration is unbounded while connected, but runtime
updates can terminate existing connections after a grace period. Neither fact
exempts the upload body cap. Do not assume chunked transfer bypasses it.
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

At an illustrative 1 Mbit/s, 100 decimal MB represents only 800 seconds of media.
A production design needs bounded upload rollover with tested fresh-header
reconnection, a documented account-specific allowance, or a changed host ingest
transport such as WebSocket messages. Chunking uploads across requests needs
explicit sequence/generation rules; simply concatenating independently encoded
WebM sessions is not a valid continuity guarantee. The existing Android HTTP
response could remain in a WebSocket-ingest design, but that is a protocol change.

Do not budget HTTP media streams as hibernated chat sockets. DO hibernation
requires no unfinished I/O, pending request, scheduled timer or ordinary WebSocket.
An active HTTP response stream keeps work in flight. Even changing the host
leg to a hibernatable WebSocket does not remove the device HTTP leg. [DO lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)

Each DO is single-threaded; documentation lists a soft 1,000 requests/second/object
limit, 30-second default CPU budget configurable to five minutes, and 32 MiB
maximum received WebSocket messages. These are not measured throughput promises.
A per-display object avoids a single global scheduling bottleneck, but chunks,
heartbeats and memory must still be bounded. [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/)

DO placement is near initial access by default and currently does not relocate
after creation. Location hints are best-effort, not guaranteed; jurisdiction
constraints are separate. Both peers reach the same state location, so an edge
hostname does not establish shorter media latency. Test the real host/device
region pair, including cold starts and paths through another region. [DO data location](https://developers.cloudflare.com/durable-objects/reference/data-location/)

## Duration model: calculate it before calling this cheaper

DO Paid includes 1 million requests/month, then $0.15/million; 400,000 GB-s/month,
then $12.50/million GB-s. Active/non-hibernatable duration uses a 128 MB allocation
per object regardless of actual heap use; simultaneous requests on that object
share duration. Current documentation explicitly says: “For example, 500,000 GB-s of billable
compute duration is rounded up to 1,000,000 GB-s and billed accordingly.” [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

For an illustrative 30-day month with `N` continuously active per-display objects,
using the documentation's decimal-memory convention:

```
GB-s = N × 2,592,000 seconds × 0.128 = N × 331,776
DO duration charge = ceil(max(0, GB-s - 400,000) / 1,000,000) × $12.50
```

| Continuously active displays | Duration charge only |
| ---: | ---: |
| 1 | $0.00 |
| 2 | $12.50 |
| 10 | $37.50 |
| 100 | $412.50 |

These are calculations, not measurements or full bills. Add shared subscription,
request, CPU, storage and observability usage. Billing granularity and allowance
consumption must be verified in the target account before relying on estimates.

The existing three-second device heartbeat alone generates 864,000 requests per
30 days/display; twenty-second idle host polling adds about 129,600. Reconnects,
control traffic and rollover add more. A port must count both Worker and DO
requests where routed through both. Per-byte CPU and actual billable duration
remain unknown until measured on Cloudflare. See [bandwidth-cost.md](bandwidth-cost.md)
for current-stack payload measurements and DigitalOcean assumptions.

## Video usage terms: scoped uncertainty

The Free/Pro/Business CDN clause requires an appropriate paid service to serve
video/large files and names the Developer Platform among examples. It does **not**
by itself establish that a paid Workers/DO implementation of this private relay
is prohibited, nor that an ordinary CDN proxy is sufficient. [Application-service terms, CDN section](https://www.cloudflare.com/service-specific-terms-application-services/)

Developer Platform terms separately permit limiting requests/storage when usage
burdens the network and require compliance with developer documentation. We have
not inspected this account's agreement or obtained Cloudflare confirmation for
continuous private WebM forwarding at the intended volume. Obtain that confirmation
before treating published pricing as a sustained-video commitment; no terms were
accepted during this review. [Developer Platform terms](https://www.cloudflare.com/service-specific-terms-developer-platform/)

## Alternative: direct-first WebRTC with TURN fallback

This deserves a separate isolated prototype if the goal is reducing **bytes through
any central relay**. WebRTC uses ICE candidates and separate application signaling;
TURN relays media when direct connectivity cannot be established, with authenticated
TURN access. Direct success is network-dependent, not an assumed percentage.
[WebRTC peer connections](https://webrtc.org/getting-started/peer-connections),
[TURN overview](https://webrtc.org/getting-started/turn-server)

For Canvas this is not an endpoint swap. The Chrome extension currently encodes
captured tracks into WebM; it would instead attach the owned tab's audio/video
tracks to a peer connection and coordinate capture lifecycle, resize and restart.
The Android client currently consumes progressive HTTP WebM through Media3; a
native WebRTC receiver/decoder/rendering integration and APK compatibility path
would be required. Existing WebM transport should remain a rollback option during
an eventual approved rollout, not be silently replaced.

Signaling must reuse the current paired device/host roles, generation fences,
revocation and single-viewer policy. Offers, answers and candidates must be bounded,
expire and belong to the selected display. Provision short-lived TURN authorization
only through that authenticated channel in a future implementation; never put
shared TURN secrets in authored pages or create a public media feed. This document
creates no credentials and makes no firewall changes.

For distinct displays, direct media still costs the rendering host one outbound
stream per peer: approximate host uplink is the sum of all peer bitrates, plus
protocol overhead/retransmissions. Direct connections remove central media egress,
not the host's upload requirement. With no SFU/fanout layer, adding more displays
does not become one upload automatically. Receiver/encoder CPU and bandwidth must
be measured, particularly for simultaneous independent dashboards.

Use a **byte-weighted** measured TURN fraction `f` and actual total encoded media
`B`, adjusted for measured transport overhead `h`:

```
TURN relay payload estimate = B × f × (1 + h)
TURN charge = provider_rate × max(0, provider_billable_GB - included_GB)
total = signaling/compute + TURN charge + host network cost + other services
```

Provider billing can count different transfer directions, so `provider_billable_GB`
needs its actual meter definition. No TURN provider/rate is selected here. Measure
ICE setup p50/p95, direct-success ratio, byte-weighted fallback ratio, loss/RTT,
reconnect/ICE-restart time, decoder drops and host CPU/uplink across same-LAN,
ordinary WAN and restrictive-network fixtures. A claim of cheaper service or lower
latency requires those results and a physical Android validation; none exists yet.

## Isolated proof-of-concept acceptance gates

1. Use a new test namespace and synthetic identities only, with explicit approval
   before deploying anything. Replay the relay's auth, duplicate-viewer, stale
   lease, revocation and unknown-outcome tests against the candidate.
2. Cross the documented upload boundary deliberately, and run static/animated
   VP8+Opus for at least a day. Check byte identity, fresh WebM header after every
   reconnect, no accidental range/caching behavior, and source-to-decoder timing.
3. Throttle or blackhole the viewer; disconnect either role during admission and
   streaming; force DO restart/deployment interruption. Require bounded memory,
   prompt cancellation, no cross-generation bytes and no replay of mutations.
4. Record per-screen CPU-ms, DO active GB-s, requests, actual bytes, queue depth,
   p95 startup/reconnect latency and billing meters. Compare the same workload and
   geography with the current relay; local mocks cannot establish Cloudflare cost.
5. Separately test WebRTC direct and forced-TURN paths if pursuing that alternative;
   retain the paired-session security contract and validate APK behavior before
   replacing the existing transport.

The architectural review is complete. Migration remains unimplemented and
unmeasured. Account entitlement/terms confirmation, approved isolated cloud testing
and receiver validation are the decision gates; no production access was required.
