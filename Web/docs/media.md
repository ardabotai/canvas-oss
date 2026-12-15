# Video in Canvas Web

Use `<nova-video src="https://www.youtube.com/embed/VIDEO_ID?playsinline=1" title="Live stream" style="width:100%;height:100%"></nova-video>` in HTML, or the same custom element in React JSX with an object-valued style. Give its container an explicit size. Standard approved provider iframes are also adapted for compatibility.

## Playback modes

- YouTube and Vimeo embed URLs: real inline provider players.
- Subscription services are excluded. No catalog, placeholders, external links or app launchers are provided. Unsupported URLs are rejected by the media policy.
- Direct public HTTPS MP4/WebM: ordinary HTML video elements, subject to normal browser media support.

Assume a TV or mounted monitor with no mouse or keyboard on every device, including desktop browsers and Cast receivers. Agents must keep workflows inside Canvas and use the available navigation, state, data and script commands. No provider-player remote bridge is implemented. YouTube TV is distinct from ordinary YouTube; native app handoff is not provided.

## Isolation

Generated code stays in an opaque `allow-scripts` iframe with `frame-src 'none'`. It measures approved video slots and sends bounded placement messages. The outer host independently checks exact HTTPS provider hosts, paths, URL options, identities, counts and finite/clipped rectangles. Only approved embed URLs can produce a player, regardless of component-supplied flags.

Approved players are separate, cross-origin iframes within the component surface, underneath Canvas's loading and control layers. They receive scripts, their own origin, presentation, autoplay, encrypted-media, fullscreen and picture-in-picture permissions. They receive neither Canvas credentials nor component state. Camera, microphone, geolocation and clipboard access remain disabled. Provider messages cannot impersonate the generated frame's state bridge. Arbitrary, relative, credential-bearing, redirect and insecure iframe URLs are not admitted.

The provider receives only the public Canvas origin as HTTP referrer. This supplies [YouTube's required player identity](https://developers.google.com/youtube/terms/required-minimum-functionality#api-client-identity-and-credentials) without disclosing pairing/preview fragments or page paths. Relaxing the generated srcdoc sandbox to allow-same-origin would expose Canvas storage; this implementation never does that.

Unsupported-service URLs never become iframe sources or external links. `get_canvas.result.media.externalPlayback` is always false. A component containing only unsupported media fails validation and preserves the previous component. A successful shell paint is not proof of media playback. Proxy or WebRTC delivery is not implemented or qualified.

## Authoring and verification

Use rectangular, responsive slots and keep custom controls outside player rectangles. The hosted player sits above generated content; decorative masks, overlapping custom controls and 3D transforms are not supported. Resize and clipping are measured; hiding/removing a slot unloads the player. Agents can update src to change feeds. Native player controls may be visible, but cannot be the required interaction path for a person with no input device. Cross-origin DOM access and YouTube iframe API forwarding are not provided.

Muted autoplay may be available; sound generally requires user interaction. Synthetic agent clicks and preview gestures do not grant live-TV activation. Report this limitation rather than directing the person to find a mouse, keyboard or another app. Never autoplay hidden streams or multiple YouTube players. A component paint receipt validates the shell, not provider playback. Inspect a private preview and verify actual advancing video before claiming a stream is playing. Account restrictions, embedding-disabled videos, unavailable streams and DRM failures need an accurate message inside Canvas, with the agent explaining the limitation in the existing conversation. Still snapshots must not be described as moving video.

The provider policy lives in `control/media-policy.ts` and drives the renderer, trusted host, `/agent.json`, `/agent`, and generated `SKILL.md` guidance. `tests/media.test.ts` covers URL policy and hostile placements. `e2e/media.spec.ts` covers HTML/React, isolated previews, referrer minimization, provider-origin storage, blocked arbitrary frames, forged bridge messages, and unsupported-source rejection with no external tabs or provider requests in Chromium/mobile WebKit. Provider responses in those deterministic tests are explicit fixtures; they do not qualify subscriptions or real streaming.

## Local qualification (2026-09-26)

Installed desktop Chrome played the real YouTube IFrame API demo video (`M7lc1UVf-VE`) inside Canvas after a trusted Play click. The video element reported `paused: false`, `readyState: 4`, and advancing `currentTime` (9.324405 → 11.82987 seconds). This qualifies that public video in that browser, not arbitrary live streams, subscriber accounts, or a physical Chromecast.


The Chrome playback observation used a trusted Play click; it does not prove hands-free startup or sound on a TV without an input device.
