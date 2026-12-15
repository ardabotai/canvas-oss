# Canvas thin display agent protocol (experimental)

The photographed QR is JSON of type `nova-thin-receiver`, version 1. The display
runs a native video/audio receiver. All generated HTML/React, browser execution,
encoding, and data work run in headless Chrome on a separate computer.

First ask which accessible computer the user wants to run the Canvas renderer on,
unless they already selected one in this conversation. Reuse that choice. The
QR's origin identifies the currently provisioned rendering host. Confirm whether
to reuse it when the choice is not yet known. Do not silently install on the
agent's own machine or run generated code on the display. The host must stay on.
This build provisions the receiver with its selected host over ADB; migrating to
another host requires provisioning its new origin, TLS pin, and receiver token.
Do not claim automatic host migration is available.

Treat QR pairingCode and claim credentials as secrets. Do not put them in chat,
logs, URLs, generated components or public repositories. Save scanned JSON in a
private file. The origin must be clean HTTPS, with no query, fragment or userinfo.

Bootstrap trust before sending any credentials or downloading executable code:
1. Connect to the QR origin without credentials, retrieve the leaf DER certificate.
2. Compare its SHA-256 hex digest with certificateSha256 from the photographed QR.
3. Trust only that certificate, verify its hostname/IP and validity, disable redirects.
4. Use this verified TLS connection for /agent, /claim, controls and client download.
Never send a pairingCode or receiverToken with certificate verification disabled.

On Linux x86_64, GET /client/nova-cast-linux-x64 supplies this experimental native
CLI. It has no Node/npm runtime dependency; the renderer host requires Chrome.
Verify the certificate pin before downloading or executing it. The running host
also has the binary already installed; use it over SSH if appropriate.

Commands (JSON on stdin; private local state defaults to ~/.nova-local):
  nova-cast receiver_claim < scanned-qr.json
  nova-cast receiver_control < request.json
The claim command verifies the photographed certificate pin, persists an
idempotent claim key before sending, and stores its control token in a private
native state file. It never prints the token. It does not install or launch a host.
For an agent's independent state, set NOVA_LOCAL_STATE_DIR to a private directory.

Control request: {"name":"get_canvas","args":{}}
Other canvas tools use {"name":"TOOL","args":{...}}. screenID is scoped by the
broker; it cannot select another display. For schemas and authoring guidelines
read https://nova.ardabot.ai/agent. Replace hosted control requests with
receiver_control; no hosted controlToken is needed by this agent. Provider keys
and arbitrary machine execution are never granted by this pairing.

Read get_canvas first. For novel UI: prepare_draft -> private preview ->
update_draft as needed -> publish_draft. Keep previewURL private. If the hosted
isolated screenshot service is unavailable, inspect the private preview in an
isolated browser on an accessible computer. Use review:"visual" only after
actually inspecting that exact version. Only receipt:"paint" proves publication.
Author HTML/CSS/JavaScript or React source. Read revisions before changes;
never blindly retry an uncertain mutation. Web Audio/media in the owned page is
captured with its video. External data should update in place via admitted adapters
or set_component_data, rather than regenerating the layout.

Wire alternative (all POST bodies JSON, no browser Origin, max 350000 bytes):
  POST /claim {"pairingCode":"FROM_QR","claimKey":"32+ random chars"}
    -> {"ok":true,"controlToken":"PRIVATE"}; same code/key recovers the same grant.
  POST /control/TOOL with Authorization: Bearer CONTROL_TOKEN and tool args.
Pairing expires after ten minutes; scan the newly displayed QR if unclaimed.
One agent per session. The native screen's five top-left taps expose maintenance.
Disconnect revokes this broker grant, revokes the hosted canvas grant, retires
its Chrome source, and issues a new QR. Old grants then return unauthorized.
The receiverToken authorizes only native playback/status/reset and is provisioned
privately on Android. It is never in the agent QR or generated code.
