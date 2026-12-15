# Private draft review

The default agent workflow for **novel UI** is `prepare_draft` → `screenshot_draft` → grade TV-distance density, empty dead space, readable icons/temps, clipped content and broken panels → `update_draft` and screenshot again until it clears → `publish_draft`. Never put `previewURL` in chat or attach the preview to the user unless they ask. Use `review: "visual"` only after an actual screenshot of that version; otherwise `structural`. The last call approves an exact version, validates it on the live screen, waits for `ok` and `receipt: "paint"`, saves it and fades the loader. `set_agent_status: finished` never publishes.

Each canvas holds one draft in browser memory for 15 minutes from preparation. Edits increment its version without extending expiry. Reload discards the draft. Published workspace persistence is unchanged. Drafts are not a durable queue or shared library.

The live workspace remains unchanged during preparation and review. A first component retains the cube review loader; an existing component remains available. Preview interactions modify a scratch copy only. Any live workspace change makes the original review stale. The agent must rebase explicitly with current state/data for edits and review again. A changed container size or DPR also requires a refreshed draft and review.

`/preview#CAPABILITY` is a private bearer link. The page removes the fragment, then POSTs it in an Authorization header to `/control/draft-preview`. AES-GCM wraps the agent credential server-side with origin/domain separation, draft ID, exact version and expiry. The preview client and its generated iframe never receive an owner or agent credential. The endpoint invokes only authenticated `read_draft`, so disconnect revocation and browser-owned draft lifetime remain authoritative. Preview grants cannot authorize normal HTTP or MCP commands. Responses are no-store; referrers are disabled.

The original canvas must remain online for preview reads. The live browser must be visible when publishing; agents opening previews in the same browser should return the live tab to the foreground first. A TV in a separate browser can remain visible while an agent inspects its preview elsewhere.

Call `screenshot_draft` with `draftID` and `expectedVersion` to receive an MCP PNG of that exact private draft. Hosted MCP and the Node CLI (`@nova/local-connector`) both list the tool. It uses the isolated preview worker — the same private draft the browser preview tab and Cast Streaming review before publish — not a live TV or host-Chrome capture. External assets, feeds, sockets and embedded media are blocked; this verifies layout only. A missing live draft returns `draft_unavailable`. Catalog weather/clock/countdown and the other approved boards first paints stay on `render` and do not need a screenshot.

Preview frames use the target CSS dimensions, scaled down only to fit the inspecting browser. Set the agent browser viewport to target width × (target height + 72px toolbar) for an unscaled interaction check, and configure target DPR where supported. The toolbar reports target and actual DPR. Browser previews do not prove physical TV output, hardware/media behavior or external-provider success.

Drafts use the existing opaque iframe sandbox and renderer. State/storage isolation does not prevent generated code from making normal HTTPS requests with external effects. Agents should avoid externally destructive interactions during review. Arbitrary script CPU usage is not hard-isolated. There is no feed proxy.

Read links become invalid when updated, published, discarded, expired or disconnected. Already open previews recheck every ten seconds and have a local expiry timer. Copied source cannot be recalled. Interrupted publish outcomes follow existing operation deduplication and unknown-outcome rules; never automatically repeat with a new ID. Generic status, private draft receipt and live paint receipt are distinct.

HTTP schemas, MCP tools, `/agent.json`, `/agent`, and the generated `skills/nova-canvas/SKILL.md` come from `control/commands.mjs` and `control/instructions.mjs`. Regenerate the checked-in skill with `pnpm prepare:skill`. Legacy immediate/queued component APIs remain for compatibility, but cannot bypass an active draft.

Validation: `tests/preview.test.ts` exercises capability confidentiality, expiry, scope, version and origin checks. Elixir session tests distinguish draft receipts from publication paint. `e2e/drafts.spec.ts` uses real HTTP, MCP, WebSocket and rendering in Chromium and mobile WebKit, including scratch state, versioned preview links, duplicate publication, stale revisions/dimensions, failed-render preservation, expiry, reload and revocation.

## Deterministic lint and the publish gate

The isolated worker lints the rendered component frame after the screenshot
(`preview-worker/lint.mjs`) and returns `lint` with `screenshot_draft`. Checks
are graded against the canvas (viewport) height so 1080p and 4K grade alike:

| Code | Severity | Meaning |
| --- | --- | --- |
| `page_overflow` | error | Document larger than the frame (the sandbox clips, never scrolls). |
| `offscreen_text` / `clipped_text` | error | Text outside the frame or cut by a hidden-overflow ancestor (glyph-box slack for large numerals). |
| `text_too_small` | error | Font below 1.1% of screen height (12 px at 1080p). |
| `low_contrast` | error / warning | Contrast below 3:1 / 4.5:1 against a solid effective background. |
| `broken_image` | error | Inline (data:/blob:) image failed to decode. External images are only `external_image_unverified` warnings because the worker blocks them. |
| `runtime_error` | error | Renderer error diagnostics during paint. |
| `isolated_render_failed` | error | The worker could not paint the draft at all. |
| `text_small` | warning | Below 2.2% of screen height (24 px at 1080p). |
| `outside_title_safe` | warning | Fullscreen text inside the 3.5% overscan margin. |
| `truncated_text`, `dead_space`, `sparse_layout` | warning | Ellipsis, a large empty rectangle (>30% of the frame), low ink coverage. |

`publish_draft` reuses the lint recorded for the exact (credential, draft,
version) — or renders once on demand when no screenshot was taken — and
refuses error-level findings with `quality_gate_failed` unless the agent passes
`overrideReason` (12–500 chars). The gate-only field is stripped before the
command reaches the browser. The receipt carries `quality: {checked, errors,
warnings, overridden?, overrideReason?}`; without a configured worker it is
`{checked:false}` and publication proceeds as before. All shipped catalog
boards lint with zero errors (`tests/draft-lint.test.ts`).
