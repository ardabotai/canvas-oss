# Android build verification — 2026-10-26

## Authorized license and compatible toolchain

The operator explicitly authorized accepting the [Android Software Development Kit License Agreement](https://developer.android.com/studio/terms) for this temporary isolated build. The conventional Google SDK manager displayed `android-sdk-license` (January 16, 2019) and acceptance was confirmed at its prompt. Its acceptance record is under `$TMPDIR/canvas-task3-android/sdk/licenses/android-sdk-license`. No preview or unrelated license was accepted. Earlier manually derived hashes did not satisfy Gradle; SDK-manager acceptance resolved that interoperability issue. This supersedes the earlier approval blocker.

AGP changed 9.1.0→9.2.1 and Gradle 9.3.1→9.4.1, including CI and README. [Official AGP compatibility](https://developer.android.com/build/releases/agp-9-2-0-release-notes) documents API37 support and Gradle9.4.1/JDK17/build-tools36.0.0. The existing unsupported-compile-SDK warning is resolved. SDK platform37.0/build-tools36.0.0 were installed only into the temporary SDK. No target/minimum SDK behavior changed.

## Passed

- Full Android Activity compilation and unsigned debug APK assembly: `BUILD SUCCESSFUL`, 14 seconds; AGP9.2.1, Gradle9.4.1, Temurin17.0.21+9.
- Gradle `:app:testDebugUnitTest`: six tests, zero failures/errors/skips (three ReceiverHealth and three DisplayDimensions). This supersedes helper-only compilation evidence.
- APK ZIP integrity and `aapt dump badging`: package `local.skylight.novakiosk`, versionCode11/versionName1.10-canvas, minSdk26/targetSdk32/compileSdk37.
- No default debug keystore was created. No app was signed or installed on a device.

Artifact: `LocalConnector/android-receiver/app/build/outputs/apk/debug/app-debug-unsigned.apk` (5,710,285 bytes; ignored build output, not committed).
SHA-256: `af4da675cf47df85d3d1a9ed04562491229edd0d32c89128173e4f7fb864d054`.
Log: `$TMPDIR/canvas-task3-android-unsigned-debug.log`.
JUnit XML: `app/build/test-results/testDebugUnitTest/`.

To avoid signing credential creation, the temporary `$TMPDIR/canvas-task3-android/unsigned-debug.gradle` contains:

```groovy
gradle.beforeProject { project ->
    project.plugins.withId('com.android.application') {
        project.android.buildTypes.debug.signingConfig = null
    }
}
```

From `LocalConnector/android-receiver`:

```sh
JAVA_HOME=$TMPDIR/canvas-task3-java/jdk-17.0.21+9 \
ANDROID_HOME=$TMPDIR/canvas-task3-android/sdk ANDROID_SDK_ROOT=$TMPDIR/canvas-task3-android/sdk \
GRADLE_USER_HOME=$TMPDIR/canvas-task3-android/gradle-user \
$TMPDIR/canvas-task3-android/gradle-9.4.1/bin/gradle --no-daemon --max-workers=2 \
  --init-script $TMPDIR/canvas-task3-android/unsigned-debug.gradle \
  :app:assembleDebug :app:testDebugUnitTest
```

## Failed check retained and remaining limits

Unsigned release assembly compiled the Activity and ran the six tests but failed `lintVitalRelease` on the existing `ExpiredTargetSdkVersion` Google Play rule (targetSdk32). Log: `$TMPDIR/canvas-task3-android-full-final.log`. No rule was suppressed, lint baseline invented, or target SDK raised to bypass it. This sideloaded kiosk's behavior must be validated before a target-SDK migration; Play/release packaging is not certified. Compilation also reports two third-party annotation metadata warnings and existing deprecated API/Gradle-feature warnings, not errors. Full lint cleanliness is not claimed.

Physical Media3 decoding, display output, WAN/TLS/proxy staging, thermal endurance and signed release/installation are not covered. The unsigned APK cannot be installed as-is and is a review/build artifact, not a published release.
