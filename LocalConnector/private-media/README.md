# Private media control foundation — controlled local phase

This is opt-in application code and a reproducible browser integration harness,
not a deployed provider-login feature. It is deliberately separate from native
`display-browser`, its broad agent-browser/CDP launcher, existing Canvas control
routes, and the live renderer. The constructor admits **only explicitly marked
controlled loopback fixtures**. No Netflix, YouTube TV, Spotify or other real
provider adapter is shipped or qualified.

## What is implemented

`session.mjs` owns a separate sandboxed Chromium process per user/provider/host
scope, with a temporary profile and inherited debugging pipe. No CDP socket,
browser handle, cookies, DOM, console, network response or arbitrary evaluation
is exposed through the agent HTTP surface. `server.mjs` binds loopback only and
requires distinct owner, agent and receiver capabilities supplied by a trusted
bootstrap. An optional synthetic identity adapter now provides an actual owner
sign-in page; it is not connected to real Canvas accounts. Tests generate synthetic capabilities; there is no real-account
bootstrap, credential provisioning, existing pairing migration or production
registration in this phase.

The agent's `request_control` action returns a plain `/takeover` link. That link
is **not a credential**. A separately authenticated owner browser must open it;
the owner UI obtains and consumes a short-lived, one-use handoff internally.
With `FixtureOwnerAuth`, the owner opens `/owner/login`, signs in using only the
synthetic fixture identity, and returns to the same takeover page. Owner grants
are rotated, bounded by expiry, throttled on failed login and revoked on logout.
All private routes require both owner identity and the private-session grant.
The legacy trusted bootstrap can establish an owner's HttpOnly cookie through
`POST /owner/session` only when the synthetic identity adapter is absent. Never give that capability or
the owner-only one-use ticket to the agent. QR display is unnecessary.

The private page shows screenshots of the **same host tab**, maps touch/click
coordinates to its fixed viewport, supports swipe/scroll, Tab/Enter/Backspace,
and has a mobile text area for keyboard entry or explicit native clipboard paste.
Send inserts text into the focused host input and clears the buffer. There is no
silent clipboard read or phone-local provider login/cookie transfer. The UI
handles changed link fragments, reload, rotation and expired sessions. Done
requires an approved playback page without password fields or child frames;
Cancel and errors keep public output blocked. Private-session expiry never
resumes playback automatically.

Before admitting private input, the broker revokes agent control, drains prior
controls, closes the sender peer and waits for the authenticated receiver to
clear video/audio and acknowledge the new generation. Unauthorized document,
auth redirect and subframe navigation is aborted before public paint. A deferred
main-frame auth navigation is loaded only after that privacy barrier. Popups are
closed; capture stays on the owned tab. In-flight agent results and owner input
are fenced; bounded command timeout closes only the owned browser.

Scoped actions are `search`, `open`/`select`, `play`, `pause`, `seek`, `volume`,
`captions`, `fullscreen`, and `status`. Search/select use a trusted adapter's
bounded catalog, not arbitrary URLs, DOM selectors or page text. Status reports
actual media-element state, host fullscreen, available captions, and explicitly
**unverified** audio output / **unknown** receiver fullscreen. Receiver evidence
must be measured separately. Playback errors and missing media do not become
success just because frames exist.

The receiver uses the existing tab-capture extension and WebRTC sender, with
local authenticated offer/answer exchange. Receiver reload reuses its scoped
lease, stale/private signaling is refused, and disconnect/error clears playback.
This prototype adds no TURN service and does not replace production transport.
A WebM-to-MSE prototype was rejected during testing because Chromium's MSE parser
rejects the existing muxer's interleaved block ordering; production encoder code
was not changed. Current local qualification is RTP, not a new HTTPS fallback
qualification.

Optional Remember encrypts a bounded cookies/localStorage snapshot using an
externally supplied 32-byte key, scoped as user/provider/host, in a 0700 directory
with 0600 atomic files. Pending commits are revocable and serialized against
Forget, including after a command timeout. Forget closes the browser and removes
only that scope's saved state. Disconnect closes the browser; an explicitly
remembered snapshot remains until Forget. No IndexedDB/sessionStorage, passkey
transfer or provider-specific renewal is promised.

## Run the controlled tests

Use installed Web Playwright dependencies, Chrome/Chromium with its sandbox
working, FFmpeg and an available local audio output (the existing CI virtual
sink is suitable). Do not point this harness at production or a personal account.

```sh
node LocalConnector/private-media/session.test.mjs
node LocalConnector/private-media/owner-auth.test.mjs
NOVA_HOST_CHROME=/usr/bin/chromium node LocalConnector/private-media/e2e.mjs
```

The harness creates temporary loopback services, fake identities and an
unprotected generated clip. It uses the real headless browser, phone-sized
browser UI, tabCapture, VP8/Opus RTP encoder and software decoder. It checks
pixels, decoded PCM, playback/fullscreen, private silence, replay/expiry,
reconnect, scoped persistence and isolation. Cleanup closes owned browsers and
removes temporary profiles and the synthetic encrypted vault. Fixed error codes
are returned rather than raw browser exceptions. Node state tests additionally
hold a real vault commit beyond the six-second command timeout to prove Forget
cannot be undone by its late completion.

## Boundaries before any real rollout

- This protects against the scoped agent APIs, **not hostile code with the same
  OS identity**, an administrator, or a malicious local web service. Localhost
  cookies are not port-isolated; unique cookie names prevent accidental session
  clobber, not a hostile localhost service from receiving matching cookies.
- Temporary Chromium profiles still write data to disk. Normal cleanup is tested;
  hard-crash erasure, encrypted profile storage, OS isolation and key lifecycle
  require a production design. Do not call this zero-retention login.
- Arbitrary provider pages can draw account overlays through same-document
  script without navigation. URL checks/password detection alone cannot prevent
  pre-paint disclosure. Real adapters need a separately reviewed media-only
  presentation boundary or a proven provider-specific isolation contract. The
  hard controlled-fixture restriction must not simply be removed.
- Real phone access needs an approved authenticated HTTPS owner transport and
  owner identity binding, plus CSRF/origin/session and receiver-ack integration
  with the actual product. This loopback server is not reachable from a phone
  on another computer and must not be exposed through an ad hoc tunnel.
- Physical iOS keyboard/clipboard/rotation, accessibility, passkeys, MFA,
  provider automation restrictions and protected output remain unqualified.
  Google may reject automated-browser sign-ins ([official guidance](https://support.google.com/accounts/answer/7675428?hl=en)). Protected media may be unavailable; no DRM bypass or browser concealment is
  implemented. An emulated mobile viewport is not an iOS test.
- Existing HTTPS compatibility fallback, physical receiver updates and deployment
  of this subsystem are separate reviewed work. No production grants, provider
  sessions, firewall/network changes or real third-party logins are authorized
  or performed by these tests.

## Remaining engineering and approval boundary

This phase does not finish the usable phone-link product. Work that can proceed
locally with synthetic identities, without new accounts or network permissions:

1. Integrate an owner identity/session broker with the existing Canvas ownership
   model; bind admission to authenticated owner, host, provider and receiver, and
   test revocation, cross-user rejection and CSRF under local TLS fixtures.
2. Design a media-only presentation boundary that cannot show provider account
   overlays, and test malicious same-document mutations before admitting any
   real provider adapter. Keep the current controlled-fixture restriction.
3. Integrate the restricted commands with agent tools and receiver privacy
   acknowledgment, while keeping unrestricted disposable browser tooling unable
   to attach to credential-owning processes. Test transport failure/fallback.
4. Implement lifecycle supervision, crash recovery/cleanup, encrypted-profile
   policy, retention and key rotation using synthetic keys; test process crashes.
5. Add accessibility and native mobile-browser tests, including virtual keyboard
   and explicit paste. Chromium viewport/touch emulation is only partial evidence.

Production owner HTTPS routing, persistent grants/key provisioning and deploying
this authentication subsystem require separately scoped authorization. Real
provider sign-in and platform qualification also need explicit authorization;
none is implied by the controlled fixture tests. No new paid service is required
by this local phase.

A read-only check on the authorized Mac found Xcode and iOS 26.5, 27.0 and 27.1
Simulator runtimes, including a shutdown iPhone 17 Pro. The attached Xcode control
tools execute on Linux and fail with `spawn xcrun ENOENT`; `axe`, `idb` and
`serve-sim` were absent from the Mac SSH PATH. Native testing instead uses the
already installed Apple XCTest framework and locally authored test runner over
SSH. No third-party helper, tunnel, trust change or real account is needed.
The harness creates its own disposable devices and preserves existing devices.

## Owner-flow continuation

The loopback broker accepts optional trusted TLS key/certificate configuration;
HTTPS cookies are Secure and HttpOnly. The TLS regression creates a one-day
synthetic certificate, trusts it only in that test client and deletes it. No OS
trust store or public routing is changed. Browser E2E currently tests the owner
form over loopback HTTP; native mobile HTTPS remains unqualified.

Synthetic owner expiry deliberately suspends even public playback. This is a
conservative fixture policy, not a production long-play session policy. Logout
is supported only with the identity adapter; the legacy capability bootstrap
cannot promise revocation through a logout button. Broker close is idempotent;
unexpected browser disconnect suppresses output and attempts bounded temporary
profile cleanup through the same shared cleanup promise used by normal close.
Hard host/process crashes still need an external lifecycle supervisor.

Adapters must explicitly declare `presentation: "trusted-fixture-whole-tab-v1"`.
The configuration is copied on construction so caller mutation cannot expand
approved paths afterward. This contract means the authored controlled fixture
is trusted not to draw sensitive same-document overlays on playback pages.
It DOES NOT implement media-only isolation for arbitrary providers. The test
adapter is not a template to enable real login pages by changing one flag.

## Existing Canvas ownership adapter (local contract tests)

`CanvasOwnerAuth` binds to a trusted bootstrap's exact `[canvas, provider, host]`
scope and existing owner token. It uses the existing
`ConnectionClient.resumeOwner(ownerToken)` contract, not an agent control token
or an invented user account API. Authorization rejects service failure, wrong
owner, scope mismatch and revoked ownership; periodic probes suspend playback
on revocation. In-flight old checks cannot revoke a newer grant. The legacy
static bearer is disabled on owner routes when an identity adapter is installed.

Only mocked connection-service responses were used here. No real owner token
was read or transmitted, and this adapter is not registered in production.
The synthetic login HTML is unavailable for this adapter: product integration
must admit the owner through the existing authenticated owner context, without
asking agents to relay owner credentials or presenting provider-token forms.
Binding this to actual Canvas owner-session transport remains integration work.

## Native Safari harness

`native/run-native.sh` creates a disposable simulator and locally authored XCTest
runner using installed Xcode, Chrome and Playwright. It needs an existing
unprotected synthetic clip and explicit installed runtime/device-type identifiers.
No package download, tunnel, signing identity or system trust change is used.
Run from the repository root on the Mac with the required environment variables
listed at the top of the script. It shuts down only its newly created simulator
and retains its result bundle and synthetic evidence for inspection.

The fixture uses fixed **synthetic-only** identities and a loopback diagnostic
endpoint exposing test counters/state, never real credentials or private text.
It must not be reused for real accounts. Native XCTest can prove simulator Safari
behavior; physical iPhone keyboard/paste, WAN and real-provider behavior remain
separate qualification. The Linux RTP E2E measures audio; native frame progression
is asserted separately and is not itself an audio measurement.

Native Safari investigation also caught two presentation issues not established
by Chromium emulation: missing UTF-8 metadata misdecoded button labels, and small
owner-login fields triggered Safari auto-zoom. HTML now declares UTF-8 and owner
inputs use mobile-sized fonts/touch targets. The remote image has explicit touch
handling, gesture-generation fencing and disabled image dragging/callouts.
Screenshot updates pause while a gesture is active; cancellation/reconnect clears
that state. These changes do not disable browser zoom or alter system settings.

The native harness is video-only. Both owned Chrome command lines are inspected
before readiness and must contain `--mute-audio`; the sender wrapper removes that
flag from `ignoreDefaultArgs` so Playwright cannot silently strip it. A prior
synthetic audio run was audible on the Mac; it was stopped, and native audible
reruns are prohibited. Audio evidence comes only from the separate Linux PCM
fixture. A delayed Done-response regression protects the phone acknowledgment
from private screenshot polling during the transition to public playback.

Observed native validation (2026-10-28): Apple Xcode 27.1 build 27A9275,
iPhone 17 Pro simulator on iOS 26.5. The complete XCTest passed in 62.1 seconds:
owner sign-in, screenshot-coordinate touch, host swipe/scroll, virtual keyboard,
explicit native paste, reload, landscape input delivered to the host, private
receiver blanking, Done acknowledgment, advancing decoded frames, reconnect and
Cancel. Both browser mute flags were verified and the clip had no audio track.
The harness shut down its own simulator and all owned browsers; existing devices
were preserved. This is simulator Safari evidence, not physical iPhone or
provider qualification. Intermediate failures included a reused simulator's
XCTest cache error; fresh disposable-device runs avoid that state.

## Phone-local zoom and pan

Private takeover supports pinch zoom from 100% to 400%. This transforms only the
phone's screenshot view; the host viewport, page zoom and public stream are
unchanged. At 100%, a vertical swipe scrolls the host. Above 100%, a drag pans the
private view; the explicit Scroll up/down buttons still scroll the host. A tap
maps through the inverse image transform to the host's original coordinates.
Multi-touch suppresses trailing taps until all fingers lift.

Zoom uses pinch only: pinch inward to return to 100%. There are no zoom or
fit/reset buttons or application zoom shortcuts. Focus the view to use arrow
keys to pan when zoomed or scroll vertically at 100%. Rotation and keyboard/browser-area resizing retain zoom and the centered source
region, clamped to the available image bounds. Reload, reconnect and private-session
termination return to fit. Translation is bounded so the view cannot pan beyond
the image. No host pinch gesture is forwarded.

Run `node LocalConnector/private-media/view-controls.test.mjs` with the existing
Web Playwright dependency (or `PLAYWRIGHT_MODULE` pointing to an installed module).
This real-browser synthetic test covers inward/outward pinch, edge tap mapping,
local pan versus host scroll, bounds, multi-touch click suppression, keyboard
controls, text entry, resize/reload/reset and cancellation. Native XCTest adds
real Safari pinch/pan and inverse-coordinate host click evidence; require its
xcresult summary to pass, not merely xcodebuild's process exit code.

Zoom extension native validation (2026-10-28): the full iOS26.5 Safari test passed
in67.973seconds, with zero failed/skipped tests. It verified pinch in/out, pan,
edge tap spacing inverse-scaled into the unchanged960×540host, fit restoration,
zoomed keyboard input, paste, rotation checks, scrolling and existing private/
public lifecycle. Safari accessibility clips the transformed image origin;
native assertions use coordinate deltas while Chromium verifies absolute tap
coordinates. Two earlier native runs failed test assumptions about pinch scale
and accessibility geometry; those assertions were corrected. No provider or
physical-phone qualification is implied.

### Finger-following rendering

Pinch and pan now update the transform model immediately and coalesce visual
writes with `requestAnimationFrame`. Active gestures have no easing or timed
interpolation. The midpoint remains anchored; layout bounds are measured at
start/resize instead of on every move, and live zoom announcements wait until
movement finishes. A smaller zoomed-pan threshold avoids the previous 12px jump.
A remaining finger can continue panning after a pinch, but cannot become a host
tap or scroll until all fingers lift. Reversing at the scale limit responds
immediately. Reset/cancel fence pending frames so old transforms cannot return.

`native/performance.mjs` is injected **only into the disposable copied fixture**
by the native runner. It collects bounded, content-free rAF intervals and
local touchmove-arrival-to-style-notification timings during gestures. These are
main-thread scheduling measurements, not compositor frame delivery, GPU timing,
input-to-photon latency or a physical-phone frame-rate guarantee. Final flushes
following touchend are excluded. The host stream remains a separate measurement.

Matched native measurement (2026-10-28, Apple M4 Max/64GiB, Xcode27.1,
iPhone17Pro/iOS26.5 simulator): baseline `b1eb28d` versus frame-scheduled change,
same scripted gestures and corrected instrumentation, one run each. Both full
XCTest flows passed with zero failures/skips. Each captured208active-gesture rAF
intervals: median17ms for both, p95 18ms versus17ms, maximum21ms versus18ms,
zero intervals over25ms in either run. Touch-to-style-notification p95 was1ms in
both. Delivered touchmoves varied99 versus101; style notifications63 versus68.
These small samples do not establish a frame-rate gain or physical-phone feel.
A deterministic Chromium burst test separately proves20moves coalesce to one
visual write and verifies midpoint anchoring, limit reversal and pinch-to-pan.
Native fixtures remained video-only with both mute flags checked.

### Adaptive private control layout

The private view fits the source image's natural aspect ratio within the available
area, letterboxing instead of stretching or cropping at 100%. Pinch back to 100%
to fit; there are no zoom/reset buttons or application zoom keyboard shortcuts.
Landscape phone layouts place controls beside the view. Portrait layouts place
them below it. Safe-area padding and VisualViewport height/offset account for
browser chrome and keyboard occlusion; control contents scroll independently,
with Send text and Done/Cancel available at their top. No browser orientation lock is requested.

Rotation retains scale and the source point at the view center where possible;
translation clamps when that point cannot remain centered without exposing blank
space. Padding taps are ignored. This changes only the private control view,
never the host viewport or public stream. The current MediaSession host remains
960×540; generic portrait-source fit is covered with synthetic browser fixtures,
not claimed as a new portrait host-renderer mode.

Pinch-only/adaptive validation (2026-10-28):18automated tests and full real
Chromium RTP/privacy E2E passed. The browser matrix covers960×540and540×960
synthetic sources, portrait/landscape/keyboard-sized viewports, fitted and panned
rotation with clamping, letterbox no-input behavior, and unobstructed Send,
Enter, Done and Cancel. An origin-only visual-viewport motion test cancels a
stale in-flight gesture without losing zoom.

Native iOS26.5 Safari full XCTest passed in73.357seconds, zero failures/skips:
no zoom/reset buttons, pinch back to1×, repeated fit/zoomed rotation, actual
keyboard/paste and successful synthetic host login, private/public lifecycle and
video progression. Intermediate native failures exposed keyboard-obscured Send
and Enter controls; both moved into the persistent action row, and text actions
preserve input focus. Visible-area anchoring uses document page coordinates to
handle keyboard panning. Mac fixtures stayed muted/video-only and were cleaned
up. Native source remained960×540; portrait sources were synthetic Chromium
coverage. Physical iPhone, real provider and accessibility qualification remain
unrun; pinch-only zoom intentionally has no application keyboard zoom shortcut.


## Release activation boundary

The reviewed foundation may be installed as an **inactive source bundle** on a
rendering host. There is no production CLI command, public route or service
registration for it. Importing the modules starts no listener or browser; only
an explicit trusted bootstrap can create a fixture session. The Web/relay/APK
remain unchanged by this source-only release. Do not run the native fixture or
synthetic owner sign-in as a production service.

A public phone-control link is **not available** from this release. Production
activation still requires Canvas owner-session registration, an authenticated
HTTPS private channel and a reviewed safe-presentation boundary for supported
content. These are engineering/product dependencies, not evidence of provider
compatibility. Persistent credentials, live accounts or new network access must
not be provisioned implicitly to make the prototype appear deployed.

CI runs state/identity tests and the real Chromium gesture/RTP privacy fixtures.
Native iOS Safari remains separately recorded simulator evidence.

Redirect confinement: private same-origin document redirects retain normal
browser login semantics. Cross-origin redirects are blocked before following
Location. Subresource redirects (including dedicated/shared-worker fetches) are
unsupported and fail closed. These restrictions qualify controlled fixtures
only, not arbitrary providers. Remembered localStorage is seeded once in the
fresh profile; later rotation, logout, reload and iframe creation do not replay
an old snapshot. Real Chromium regressions cover these boundaries.
