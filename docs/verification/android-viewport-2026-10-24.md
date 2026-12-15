# Adaptive Android Canvas viewport — local verification

These checks used the Android receiver in the original Canvas checkout.
Existing checkouts and unrelated uncommitted work were not modified.

## Contract and behavior

Android measures the usable PlayerView after window insets/cutouts. Bounds are
reported in CSS-equivalent pixels, with Android density as devicePixelRatio;
physical DPI remains unknown. Screen dimensions are contextual. The relay binds
reports to the authenticated display, coalesces changes and replays current
metrics on host connection and commands. The host applies the logical viewport,
screen and DPR to its existing captured Chrome page before agent actions and
acknowledges application. Agent status exposes applied dimensions. Agent-browser
screenshots use that page and viewport, including its screenshot CDP session.

Resize preserves the document and responsive state, terminates the old WebM and
starts a correctly sized VP8/Opus stream automatically. Video may be downscaled
to the existing 1920x1080 encoder ceiling; CSS layout and screenshot DPR retain
the target dimensions. Android retains its last picture during player reset.

## Local checks

- Rust: 168 tests passed, no failures/skips.
- Display relay: 9 tests passed, including invalid input, density, rotation,
  coalescing, stale acknowledgement, reconnect and independent-device isolation.
- Capture JavaScript: 6 tests passed, including aspect ratio/encoder limits.
- Android: assembleDebug and 3 JUnit tests passed using JDK 17, Gradle 9.3.1,
  Android platform/build tools 37. Existing AGP/deprecation warnings remain.
- Real Chrome for Testing 156.0.8078.47 / agent-browser 0.39.2: the synthetic
  client/relay/native browser integration passed 1280x720@1, 800x600@1.5,
  540x936@2 and 936x540@2. It checks live-stream closure/restart on resize,
  retained document state, the shared Web display reader, agent screenshots
  at the correct backing size, and actual VP8 keyframe dimensions/Opus track.
- Web: 195 tests passed and the existing optional component evaluation was
  skipped; typecheck and production build passed. The pre-existing board fixture
  timeout was reproduced as 404s for its two newly precached brand assets.
  These files are unchanged on origin/main: the service worker requests eight
  assets but the old fixture served six. The repaired fixture serves all eight,
  asserts the exact cache allowlist and bounds the worker-activation wait.
- cargo fmt and git diff --check passed.
- Strict Clippy encounters existing test lints in host/viewer.rs and mcp.rs.
  Clippy passes allowing those baseline categories plus existing deprecated and
  platform dead-code warnings; unrelated code was left unchanged.

The new Android and real-browser integration checks are wired into the existing
GitHub Actions workflow. Linux CI startup initially failed before any viewport
update: Chrome's synthetic-profile log confirmed a fatal "No usable sandbox"
under Ubuntu's AppArmor user-namespace restriction. The CI job now selects the
matching official CfT sandbox helper through CHROME_DEVEL_SANDBOX. It installs
the helper root-owned/setuid only on the ephemeral CI runner and removes it at
job completion; it does not disable Chrome sandboxing or change global
AppArmor/sysctl settings. The hosted runner lacks the optional system Chrome
helper, so the job uses the helper bundled with the downloaded CfT version.
Extension discovery additionally verifies the exact owned unpacked-extension path,
including background-less extensions already loaded by Chrome's command line. These local results do not establish remote CI success.

## Physical/distribution limits

No frame was listed by this MBP's ADB or Android mDNS. No standard ADB port was
open among the MBP's existing home-LAN neighbor cache; no subnet scan was done.
The remote rendering host had no ADB binary or Android debug signing keystore.

The locally built APK signer differs from the published APK. A data-preserving
update needs the established signer/build machine, plus the frame's existing
ADB route. The installed app was not uninstalled/reset, and the incompatible APK
was not published. Physical frame layout, live media, audio and transition
behavior have not been verified for this change. No image-dependent conclusion
about the supporting photo's bottom/frame fit was made.
