# Canvas browser MVP verification

This release targets a paired browser with optional streaming from a trusted
desktop Chrome tab. The original browser owns the workspace in both modes.
The Android receiver, native Cast host and appliance use their existing paths.

## Startup measurements

Six automated runs used a production Next build, an Elixir connection service
and two disposable 1280 × 720 Chromium contexts on one Linux machine. Each run
created a new grant. The host shared its own tab with automatic test approval.
Three runs used WebRTC. Three disabled the host peer API to exercise the WebM
relay. The times below are local measurements in milliseconds.

| Interval | Median | Range | Runs |
| --- | ---: | ---: | ---: |
| Open browser to visible QR | 524 | 454–799 | 6 |
| Submit claim to connected UI | 29.5 | 26–61 | 6 |
| Submit claim through first simple HTML paint | 951.5 | 662–1499 | 6 |
| Click Share through first displayed frame, WebRTC | 1724 | 1695–1994 | 3 |
| Click Share through first displayed frame, forced relay | 1503 | 1431–1505 | 3 |

The claim and paint intervals overlap. The paint test used a prewritten
component and the direct creation API. A real agent also needs time to read the
QR, generate and inspect a draft, then publish it. Sharing adds a separate
human confirmation step. A failed peer negotiation can add several seconds
before relay startup. These samples do not predict WAN, TV or live provider
performance.

## Recheck before rollout

Follow [the deployment guide](../CanvasDeploy/README.md) for build, cutover
and rollback. Keep the preview worker isolated. To exercise the preview as
part of the browser streaming test, set `NOVA_PREVIEW_WORKER_URL` on both the
test server and the Playwright process. The test checks the exact version's
screenshot, a checked publication receipt, user confirmation, sustained video
for a static UI, clicks, agent commands, content updates and local recovery.

Local container checks used the locked dependencies staged from the build
machine after a certificate failure fetching Hex inside Docker. The isolated
Playwright container used a read-only mount of the prepared worker, renderer
and dependencies to fit the local Docker filesystem. Build all three images
from the checked-in Dockerfiles on a clean release host and repeat smoke checks
over the public HTTPS proxy before general availability.

Use a disposable target on the weakest supported device. Confirm both peers
can stop the session, the selected audio track plays only when requested,
and the screen resumes from saved state after network loss. Check a permitted
YouTube video, a gesture-required video and one blocked from embedding. The
browser tests use provider fixtures. An iframe load or a canvas paint cannot
establish that a real video is playing.
