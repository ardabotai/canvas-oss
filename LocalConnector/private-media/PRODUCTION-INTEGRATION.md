# Delegated private control pilot

Explicit display pairing delegates control to the user's agent. A paired agent
may issue a short-lived direct-control link without a second owner account or
physical-frame enrollment. This is the Canvas trust model, confirmed by the user
on 2026-10-29. Anyone holding the unused bearer link, including the issuing agent,
can redeem it first. This does not isolate the user from a malicious agent.

## Available flow

With the optional private-control host running, call:

```json
{"screen":"your-paired-screen","name":"request_control","args":{}}
```

through `canvas display-control --screen your-paired-screen`. Use the screen selector from `display-screens`.
The result contains an HTTPS URL and expiration time. Return the link to the user;
do not fetch it, preview it, log it or put it in a component. Opening the page does
not claim it until its single-use admission request succeeds. Admission expires in
60 seconds; the browser-bound session expires after five minutes. The HttpOnly,
SameSite cookie is scoped to that session. Reload can resume the same cookie;
a different browser cannot reuse the consumed link.

The phone or computer controls the SAME isolated host browser via private JPEG
frames and typed input. Pinch continuously zooms the phone-local view; pan and
inverse-coordinate taps retain accurate targeting. The view adapts to rotation,
keyboard and safe areas. There are no zoom buttons. Done and Cancel both destroy
the pilot session and restore the prior Canvas page. Expiry, host loss and failed
mutations initiate teardown. Ordinary relay agent observation/control stays blocked
until restoration is acknowledged. A cancelled frame read alone does not end a
session, allowing reload and reconnect.

## Deliberately limited first release

The deployed pilot opens a controlled, network-disabled page with temporary text,
buttons and scrolling. Do not enter real account credentials. It does not offer
arbitrary URLs, provider login, remembered provider sessions or protected playback.
The original foundation supports controlled unprotected media fixtures, but those
are test evidence, not a claim of Netflix, YouTube TV, Spotify or Google support.
The earlier separate-owner-enrollment proposal is superseded.

The secret-owning browser is separate from the unrestricted disposable browser
used by ordinary agent tools. Existing local unrestricted tools can still alter
the blank outer renderer; this trust model does not prevent a malicious local
agent from disrupting the display. During takeover the original renderer visits only
a blank public receiver; private pixels/audio never enter that capture stream.
The receiver/Android transport remains unchanged. Buffered prior PUBLIC frames may
remain briefly on a physical receiver; an inner browser acknowledgment is not
proof of physical panel erasure. The previous dashboard is restored, not replaced
with private text. No private content, cookie, input or raw browser error is
returned to normal agent tools or persisted in recovery data.

## Runtime and rollout

The optional sidecar uses existing Node, Chrome and pinned `playwright-core`
(see package-lock.json). Install the reviewed `LocalConnector/private-media`
source **and `LocalConnector/host/extension`**, preserving that sibling layout
inside a versioned release directory. Run `npm ci --omit=dev --ignore-scripts`
in its `LocalConnector/private-media` directory. The extension path resolves
relative to the installed module, not the invoking shell. Set the service
`WorkingDirectory` to the versioned release root and `ExecStart` to the absolute
Node executable plus `LocalConnector/private-media/delegated-runner.mjs`. Use a
supervised user service with
`KillMode=control-group`, restart-on-failure and a bounded stop timeout. It reads
the existing display configuration via `CANVAS_DISPLAY_CONFIG` (default
`~/.nova-local/display/current.json`); `CANVAS_PRIVATE_CLI` selects the matching
reviewed CLI binary. Do not put tokens in command arguments, logs or unit files.

The relay needs the matching DisplayRelay image. Existing HTTPS `/display/*`
routing and host outbound polling carry the private channel: no new DNS, public
port, TLS credential or human account is required. Only a host with a fresh
private-sidecar poll can issue a link; other displays remain unavailable for this
optional feature. Grants are bounded in-memory, tied to device generation and
host lease, and revoked on replacement/disconnection. Private traffic is not
stored in relay state. Private input is limited to 4096 characters and frames to
2 MiB; a bounded queue isolates slow phones.

A mode-0600 recovery marker contains only display/session/generation identity.
Startup restores the original Canvas page before polling after an interruption.
A failed restoration retains the marker and fails closed. Back up existing
production configuration/state consistently before rollout; retain the previous
relay image and CLI/service versions. To roll back, end active takeover, confirm
restoration, stop the sidecar, and restore the prior relay/CLI versions. Never
reset pairing or delete saved components as part of rollback.

## Verification

- `node --test DisplayRelay/private-control.test.mjs DisplayRelay/test/*.test.mjs`
- `node LocalConnector/private-media/build-relay-ui.mjs` then check generated diff
- `node --test LocalConnector/private-media/delegated-host.test.mjs`
- `node LocalConnector/private-media/delegated-e2e.mjs`
- `node --test LocalConnector/private-media/native-driver.test.mjs`

Browser tests use synthetic identities/content and isolated loopback services.
Native Safari simulator evidence is separate from physical iPhone qualification.
Production smoke tests must confirm live HTTPS admission, private control,
ordinary-tool blocking, restoration and unchanged pairing/dashboard; report them
separately from software tests. Keep Mac fixtures silent. No real provider login
or credentials are needed for pilot verification.
