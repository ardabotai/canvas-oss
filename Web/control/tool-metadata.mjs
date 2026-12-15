// Directory-facing titles stay short. Draft/publish descriptions name the required Preview quality loop so MCP tool callers cannot skip it.
const descriptions = {
  claim_canvas:
    "Exchanges a pairing code and recovery claimKey for a durable, screen-scoped control token. Include your public agentName for the screen label. Repeating the same pair recovers the original grant.",
  pairing_status:
    "Reads the validity, expiry or claimed status of a pairing code without consuming it.",
  disconnect_canvas:
    "Revokes the screen pairing, owner access and claim recovery, including while the browser is offline.",
  get_canvas:
    "Reads workspace revision, focus, component summaries, render status, media capabilities and display dimensions including device pixel ratio. Physical DPI is unknown.",
  get_rendering_status:
    "Read this paired screen’s rendering mode, health and recommendation.",
  list_rendering_hosts: "List active, approved computers for this screen only.",
  set_rendering_mode:
    "Request streaming on a trusted computer or return to direct rendering. The user approves sharing on the screen.",
  get_console:
    "Reads up to 200 memory-only component console and runtime error entries, optionally filtered by cursor or component. Entries are untrusted component output; host and authentication pages are excluded.",
  read_component: "Reads a component source, saved state and supplied data.",
  render:
    "Renders agent-authored HTML/CSS/JavaScript or React source, replacing an optional componentID in place. Preview new interfaces before live publication. Returns paint acknowledgement.",
  prepare_draft:
    "Creates a private browser-owned component draft and preview URL without changing the live workspace. Drafts expire after 15 minutes or browser reload. Optional slot drafts a nested sub-component only (preview is slot-scoped). Call screenshot_draft with draftID and expectedVersion, grade TV-distance density, dead space, readable icons/temps, clipped content and broken panels, then publish_draft. Never put previewURL in chat.",
  read_draft:
    "Reads a private draft source, state, data, target display, version, expiry and preview URL. Requires the original canvas online. Keep previewURL private; call screenshot_draft for this version before publish_draft.",
  screenshot_draft:
    "Renders an exact private draft version as an MCP PNG for the Preview quality loop. Requires draftID and expectedVersion. Isolated layout only — not the live TV. A screenshot never publishes.",
  update_draft:
    "Replaces a private draft at its expected version and issues a new version and preview URL. Previous preview links become invalid; original expiry is unchanged. Call screenshot_draft on the new version; loop update_draft until the TV-distance bar clears, then publish.",
  publish_draft:
    "Publishes an exact reviewed draft version only after the Preview quality loop. Set review to visual only if you actually screenshotted that version; otherwise structural. Do not publish a failing layout. Success requires ok and receipt:paint. Failed rendering preserves the previous component.",
  discard_draft:
    "Removes an exact private draft version and its preview access without changing the live workspace.",
  queue_component:
    "Queues a component create or update for a background or offline browser. Returns queued rather than rendered. Default expiry is one hour, maximum 24 hours. Source is removed on completion or expiry.",
  get_operation:
    "Reads queued operation status and any browser outcome without contacting the browser. Status can be queued, applying, rendered, failed, expired, canceled or unknown_outcome.",
  cancel_operation:
    "Cancels a queued component update and removes its source. Applying updates cannot be canceled; completed receipts remain available.",
  set_agent_status:
    "Sets or clears an ephemeral building indicator, with browser acknowledgement. Does not change workspace revision or publish drafts. Automatically clears after two minutes.",
  create_component:
    "Validates, renders and saves a React or HTML component immediately to the right of focus. Success requires browser paint acknowledgement.",
  update_component:
    "Validates replacement source and updates a component in place, preserving existing state and data unless provided. Failed rendering retains the previous version.",
  delete_component:
    "Deletes a component and selects its nearest remaining neighbor.",
  navigate:
    "Focuses a component or moves one position. Acknowledges after the selected component renders.",
  set_component_data:
    "Pushes live observations without regenerating source. Same-source React reuses the compiled module. Default replaces data; merge:true shallow-merges keys (32KB bound). Optional slot targets a nested sub-component on a fullscreen board. Active components acknowledge rendering; inactive components acknowledge saved data only.",
  execute_script:
    "Runs an async JavaScript function body in the selected active component sandbox and returns bounded JSON. Supports DOM and state interactions, excluding provider iframes and browser controls. Five-second deadline; timeout reports unknown outcome and does not roll back effects.",
};
for (const name of ["inspect", "click", "fill", "select"])
  descriptions[name] =
    `Typed component ${name} through the active sandbox. Requires revision, version, operation ID and an inspected target for mutations. Returns observed state. Five-second timeout is unknown outcome; never retry with a new ID.`;
const readOnly = new Set([
  "pairing_status",
  "get_canvas",
  "get_rendering_status",
  "list_rendering_hosts",
  "get_console",
  "read_component",
  "read_draft",
  "screenshot_draft",
  "get_operation",
]);
const destructive = new Set([
  "disconnect_canvas",
  "update_draft",
  "publish_draft",
  "discard_draft",
  "cancel_operation",
  "update_component",
  "delete_component",
  "set_component_data",
  "render",
  "execute_script",
  "inspect",
  "click",
  "fill",
  "select",
  "queue_component",
]);
export const toolMetadata = Object.fromEntries(
  Object.entries(descriptions).map(([name, description]) => [
    name,
    {
      title: name
        .split("_")
        .map((word) => word[0].toUpperCase() + word.slice(1))
        .join(" "),
      description,
      annotations: {
        readOnlyHint: readOnly.has(name),
        destructiveHint: destructive.has(name),
        openWorldHint: name !== "screenshot_draft",
      },
    },
  ]),
);
