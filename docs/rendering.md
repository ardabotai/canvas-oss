# Choosing where to render

For a normal browser tab, open Canvas and pair the screen directly. With a
component open, choose **··· → rendering**. Automatic mode suggests streaming
after sustained slow frames. Choose **this screen** to keep rendering local.

## Stream from a computer

1. Choose **stream from a computer** and open the private link in desktop
   Chrome within two minutes.
2. Enter the six digits shown on the original screen. Share only the Canvas
   host tab. Include tab audio if needed and enable sound on the display.
3. Leave the tab open. The display switches after a remote paint and a decoded
   video frame. Return to this screen or end tab sharing to resume locally.

The trusted computer receives the focused source, supplied data and saved state.
Saved changes survive switching. In-memory edits and playback position may reset.
Ordinary clicks work from the display. Use the computer for typing, dragging and
provider controls. Provider embedding and playback restrictions still apply.

Agents can inspect `get_rendering_status`, list the current session's approved
computers with `list_rendering_hosts`, and request `auto`, `direct` or `stream`
with `set_rendering_mode`. Streaming requires user approval. Only
`phase: live` confirms streaming. Check provider playback separately through
`get_canvas.media.slots`. Display refresh estimates do not measure video FPS.

## Native displays

Ask which computer should render. The [Android receiver](../LocalConnector/android-receiver/README.md)
decodes audio and video. The [native CLI](../LocalConnector/cli/README.md) on
the chosen computer runs the renderer. The [display relay](../DisplayRelay/README.md)
handles registration, commands and media forwarding. LAN Cast uses the
[Cast sink](../LocalConnector/cast-sink/README.md).

Appliance recovery reopens approved source and saved state in a fresh browser profile.
Provider cookies and logins stay out of checkpoints. Treat restored observations
as stale until refreshed. See [recovery](recovery.md), [Canvas doctor](canvas-doctor.md)
and [streaming profiles](streaming-profiles.md).
