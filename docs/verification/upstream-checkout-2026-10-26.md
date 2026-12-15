# Normal upstream checkout verification — 2026-10-26

A fresh checkout used branch `canvas/reliability-reviewed` based on real upstream `ae2657dca8664a6cb9e64cec4e7082fdf30aa48c`. The tested patch applied cleanly. All 76 patched files were byte-identical to the tested source snapshot before adding this provenance note. Both design PNGs and the existing prebuilt downloadable APK are present from upstream and untouched. No reconstructed ancestry was imported. The older `canvas` source snapshot remains preserved separately.

## Verification in this checkout

- Rust locked full suite: 191 passed. Log `$TMPDIR/canvas-upstream-rust.log`.
- Complete `Web: pnpm test`: 209 passed, one optional evaluation skipped; 31 files passed, one skipped. Includes the real isolated Elixir control suite. Log `$TMPDIR/canvas-upstream-web.log`.
- Node relay/capture/profile/feed regressions: 38 passed. Log `$TMPDIR/canvas-upstream-node.log`.
- Unsigned Android debug APK assembly and six Gradle tests: passed, 37 tasks executed. Log `$TMPDIR/canvas-upstream-android.log`. Same temporary accepted SDK/toolchain and unsigned-debug init script as [Android verification](android-build-2026-10-26.md).
- Patch whitespace check passed. Existing source-level performance/integration evidence remains applicable: implementation bytes are identical; benchmarks were not repeated merely because the checkout changed.

New checkout APK: `LocalConnector/android-receiver/app/build/outputs/apk/debug/app-debug-unsigned.apk`; SHA-256 `af4da675cf47df85d3d1a9ed04562491229edd0d32c89128173e4f7fb864d054`. This is unsigned ignored build output, not an installable release. No signing credentials or device installation were created.

The Git authentication/normal-history transfer blocker is resolved. Earlier reconstruction/authentication-blocked notes remain as historical provenance. The current review branch uses normal upstream history. Remaining limits are unchanged: targetSdk32 release/Google Play lint gate, physical Media3/display/WAN/TLS/proxy/thermal staging and hosted CI. No permission for push, merge, deployment or live-frame interruption was inferred from login approval.
