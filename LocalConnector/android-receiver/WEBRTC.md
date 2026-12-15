# Experimental direct WebRTC receiver

Default off. The saved `canvas_webrtc` Boolean and authenticated session fields
`rtcAvailable:true`, `rtcProtocol:1` are all required. Host and relay also have
independent feature flags. An explicit Boolean `canvas_webrtc` extra on the existing
MainActivity intent changes only this preference; false switches back to HTTPS.
Pairing, tokens, application data and signer are preserved. Physical installation
requires review, CI and authorized rollout using existing signing and ADB identities.

## Behavior

`RtcReceiver` creates a receive-only native PeerConnection, EGL renderer and playback
audio. It creates no camera/microphone source and requests no recording permission.
The existing authenticated Media3 WebM path remains the fallback. Each attempt stops
Media3, opens a generation-bound relay attempt, polls for the offer every 500 ms,
and sends a non-trickle answer after ICE completes or three seconds of gathering.
The complete attempt has a 15-second deadline.

Connected evidence requires answer acknowledgement, incoming audio track and the
native renderer's first-frame callback. ICE connectivity alone is insufficient.
Audio negotiation is not proof that the physical speaker is audible. Native audio
errors, ICE failure/disconnection, signaling errors and timeout close the attempt
and start HTTPS. HTTPS remains selected until explicit reconnect or a new generation;
there is no periodic retry oscillation. Offline session, reset, revocation, reconnect
and Activity destruction close the peer and release renderer/audio/EGL resources.
Asynchronous callbacks and queued network dispatch are fenced to the attempt with
thread-safe state; `/rtc/open` also sends the expected generation for server validation. Late callbacks cannot activate a
replacement. STUN/TURN settings are optional and arrive through authenticated native signaling;
see [NAT traversal](../../docs/webrtc-nat-traversal.md). Unsuccessful paths use HTTPS.

## Dependency and isolated validation

Pinned `io.github.webrtc-sdk:android:150.7871.04` is a maintained third-party native
WebRTC distribution, not a Google-published Maven binary. See the
[maintainer release](https://github.com/webrtc-sdk/android/releases/tag/v150.7871.04)
and [published POM](https://repo.maven.apache.org/maven2/io/github/webrtc-sdk/android/150.7871.04/android-150.7871.04.pom).
The tag README's older example version is not the pin. Downloaded AAR SHA-256:
`1872dda4e3bf7d6ea6f7c6e11861332081c57081a1e62fc82fab72415c69c84c`.
Its arm64 library is present; existing ABI filtering retains arm64 only. Preserve
upstream BSD and third-party notices when distributing.

Java 17, Gradle 9.4.1, AGP 9.2.1 and the existing temporary Android SDK were used:

```
gradle --no-daemon -I /tmp/canvas-task3-android/unsigned-debug.gradle \
  -p LocalConnector/android-receiver :app:testDebugUnitTest :app:assembleDebug
```

The init script sets debug signingConfig to null. All 14 unit tests passed (six
existing; eight new attempt-fencing/readiness, queued-cancellation and stats-sanitization cases).
Compilation and unsigned APK assembly passed. Existing annotation/deprecation
warnings remain; Gradle packaged the native library without stripping it.
No installation, signing-key creation, cloud deployment or physical test occurred.

## Measurements and remaining checks

Five-second telemetry exports only allowlisted counters and selected ICE candidate
types/protocol. No SDP, candidate addresses or credentials enter metrics.
`firstFrameRendered:true` means the actual first-frame event; `framesRendered:null`
remains unknown because the public renderer exposes no exact ongoing render count.
Other absent native stats stay null. RTT is not source-to-panel latency. A static
page can hold a frame, so absence of new frames alone does not trigger fallback;
continuous panel freshness is not established by the first-frame event. Native
counters follow the [WebRTC statistics definitions](https://www.w3.org/TR/webrtc-stats/).

Before rollout, validate native initialization, hardware decoding, actual source-to-
frame video/audio, viewport fit, network loss, HTTPS fallback, reconnection, disabling,
revocation and prolonged resource cleanup on the authorized device. Measure direct
success rate and physical end-to-end latency separately from unit-test evidence.
