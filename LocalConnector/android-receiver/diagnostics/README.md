# Bounded physical negotiation probe

Use only during an explicitly authorized physical-display test, after reviewing
this diagnostic code and retaining the approved dashboard and pairing state.
This is a separate instrumentation APK; it does not replace the production APK.
It briefly interrupts playback, opts into WebRTC for up to twenty samples and
restores the receiver preference to HTTPS in `finally`. The external operator
must also restore normal playback and remove the test package on timeout/crash.

Build with the existing approved SDK and Java17:

```
gradle --no-daemon -I diagnostics/probe.gradle :app:assembleDebugAndroidTest
```

Sign `app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk` on the
existing signing host with the installed application's signer. Never export its
key. Install only that test package with `adb install --no-incremental -r`.
Run with an external timeout of forty seconds:

```
timeout 40 adb shell am instrument -w local.skylight.novakiosk.test/local.skylight.novakiosk.probe.NegotiationProbe
```

In all outcomes, stop any surviving test with `adb shell am force-stop
local.skylight.novakiosk`, restart `.MainActivity` with Boolean extra
`canvas_webrtc=false`, and uninstall **only** `local.skylight.novakiosk.test`.
Do not clear data, uninstall the production app or reset pairing. Disable host and
relay pilot flags again after unsuccessful validation and verify the original display visually.

`answered` means answer submission started; `answerHttpAcknowledged` means the
successful answer HTTP callback reached the matching attempt fence. Neither
proves that the sender applied the answer. During the same attempt, read the
owned native worker's existing `rtc/stats` IPC response: its local-only
`handshake` includes sender description-presence flags and signaling/ICE enums.
`answerApplied` confirms the sender applied the remote answer; it does not
confirm that the subsequent encoder profile update completed.
The relay telemetry schema is unchanged; these local fields are not forwarded.

If acknowledgment is true but sender has no remote description, investigate the
relay-to-host answer path. If both descriptions are applied and ICE remains
checking, investigate candidate reachability. Neither result alone establishes
firewall causation. The probe emits counts, enums and booleans only: no SDP,
candidate addresses, pairing credentials, tokens or raw native error messages.

Sender `handshake.localDescription` and `remoteDescription` summarize transport
structure using bounded media sections, bundle membership/master booleans,
port-zero and bundle-only flags, effective ICE-credential presence, candidate
counts by UDP/TCP and end-of-candidates presence. A zero port is not by itself
proof of rejection: max-bundle offers can use `bundle-only` sections. Session ICE
credentials are inherited unless overridden at media level. No identifiers,
credential values, addresses, ports or fingerprints are returned. Compare the
received answer's candidate-bearing bundle master with Android's local candidate
count before concluding that network filtering caused a failed connection.

The physical candidate diagnostic reproduced an acknowledged answer with no
candidates at the sender while Android's later local description contained one.
The receiver therefore waits for an RTP candidate in the exact local-description
snapshot it publishes; gathering callbacks alone are insufficient. Candidate
visibility retries are attempt-fenced and remain bounded by the existing 15-second
fallback deadline. No trickle-ICE messages or network settings are added.
