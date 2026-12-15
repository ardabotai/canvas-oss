import { commands } from "./commands.mjs";
import { renderFailedLint } from "./quality-gate.ts";
export const screenshotSchema = commands.screenshot_draft.schema;
export const screenshotMetadata = {
  title: "Screenshot Draft",
  description:
    "Renders an exact private draft version as an MCP image for the Preview quality loop before publication, plus deterministic lint (clipped/offscreen text, text size and contrast at TV distance, title-safe margin, dead space, broken images, runtime errors). Error-level lint findings block publish_draft unless overrideReason is given. Grade TV-distance density, empty dead space, readable icons/temps, clipped content and broken panels; if it fails, update_draft and screenshot again. Uses an isolated copy of the shared renderer; external assets, feeds and embedded media are blocked. Does not show or change the live screen. Never attach this image or previewURL to the user unless they ask. A screenshot never publishes.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
};
const noLiveDraft = {
  ok: false,
  error: {
    code: "draft_unavailable",
    message:
      "No live draft to screenshot. Draft expired, was discarded, published, or lost on reload. Read get_canvas.",
  },
};
function draftError(result) {
  return ["draft_unavailable", "not_found"].includes(result?.error?.code)
    ? noLiveDraft
    : result;
}
export async function screenshotDraft(
  service,
  workerURL,
  input,
  token,
  quality,
) {
  const { draftID, expectedVersion } = screenshotSchema.parse(input);
  const result = await renderDraft(
    service,
    workerURL,
    draftID,
    expectedVersion,
    token,
  );
  if (result.ok)
    quality?.record(token, draftID, expectedVersion, result.result.lint);
  else if (result.error?.code === "preview_failed")
    quality?.record(token, draftID, expectedVersion, renderFailedLint);
  return result;
}
// Render an exact draft version in the isolated worker (image + lint).
export async function renderDraft(
  service,
  workerURL,
  draftID,
  expectedVersion,
  token,
) {
  const before = await service.invoke("read_draft", { draftID }, token);
  if (!before.ok) return draftError(before);
  if (before.result.version !== expectedVersion)
    return {
      ok: false,
      error: {
        code: "conflict",
        message: "Draft version changed. Read it again before reviewing.",
      },
    };
  if (!workerURL)
    return {
      ok: false,
      error: {
        code: "unavailable",
        message:
          "Isolated draft screenshot is not configured. The private draft was not published.",
      },
    };
  const response = await fetch(new URL("/render", workerURL), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      component: before.result.component,
      display: before.result.display,
    }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  }).catch(() => null);
  if (!response || response.status === 503)
    return {
      ok: false,
      error: {
        code: "unavailable",
        message:
          "Preview worker busy or offline. Retry screenshot_draft or inspect the private browser preview.",
      },
    };
  if (!response.ok)
    return {
      ok: false,
      error: {
        code: "preview_failed",
        message:
          "Isolated preview could not render. Inspect the private preview and get_console.",
      },
    };
  const text = await response.text();
  if (text.length > 6000000) throw Error("Oversized screenshot.");
  const image = JSON.parse(text);
  if (typeof image.image !== "string" || !image.image.startsWith("iVBOR"))
    throw Error("Invalid screenshot.");
  const after = await service.invoke("read_draft", { draftID }, token);
  if (!after.ok) return draftError(after);
  if (
    after.result.version !== expectedVersion ||
    after.result.expiresAt <= Date.now()
  )
    return {
      ok: false,
      error: {
        code: "conflict",
        message:
          "Draft changed or expired while capturing. Request a fresh screenshot.",
      },
    };
  return { ok: true, result: { draftID, version: expectedVersion, ...image } };
}
