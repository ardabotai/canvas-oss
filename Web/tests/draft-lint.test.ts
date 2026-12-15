import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { renderPreview } from "../preview-worker/render.mjs";

// Real isolated renderer (Playwright Chromium), real lint. Slow but exact.
const tv = {
  container: { width: 1920, height: 1080 },
  viewport: { width: 1920, height: 1080 },
  devicePixelRatio: 1,
};
const component = (format: string, source: string, data = {}) => ({
  id: randomUUID(),
  title: "Lint",
  version: 1,
  format,
  source,
  state: {},
  stateRevision: 0,
  data,
});
const codes = (lint: any, severity: string) =>
  [
    ...new Set(
      lint.findings
        .filter((f: any) => f.severity === severity)
        .map((f: any) => f.code),
    ),
  ].sort();

describe("draft lint in the isolated renderer", () => {
  it("passes a readable, contained full-screen board", async () => {
    const { lint } = await renderPreview({
      component: component(
        "html",
        '<div style="position:fixed;inset:0;padding:96px;box-sizing:border-box;display:grid;grid-template-columns:1fr 1fr;gap:48px;background:#111;color:#fff;font:64px sans-serif">' +
          ["72°F Sunny", "Wind 8 mph", "Humidity 40%", "UV 3"]
            .map((t) => `<div style="background:#222;padding:32px">${t}</div>`)
            .join("") +
          "</div>",
      ),
      display: tv,
    });
    expect(codes(lint, "error")).toEqual([]);
    expect(lint.passed).toBe(true);
    expect(lint.metrics.minFontPx).toBe(64);
  }, 30000);

  it("flags clipped, offscreen, tiny and low-contrast text as errors", async () => {
    const { lint } = await renderPreview({
      component: component(
        "html",
        '<div style="position:fixed;inset:0;background:#000;color:#fff;font:48px sans-serif">' +
          '<div style="position:absolute;left:200px;top:200px;width:180px;height:60px;overflow:hidden;white-space:nowrap">Clipped headline text</div>' +
          '<div style="position:absolute;left:1700px;top:400px;white-space:nowrap">Offscreen label</div>' +
          '<div style="position:absolute;left:200px;top:600px;font-size:9px">fine print</div>' +
          '<div style="position:absolute;left:200px;top:800px;color:#222">Dim status</div>' +
          "</div>",
      ),
      display: tv,
    });
    expect(codes(lint, "error")).toEqual([
      "clipped_text",
      "low_contrast",
      "offscreen_text",
      "text_too_small",
    ]);
    expect(lint.passed).toBe(false);
  }, 30000);

  it("treats deliberate ellipsis and line clamp as truncation, not clipping", async () => {
    const { lint } = await renderPreview({
      component: component(
        "html",
        '<div style="position:fixed;inset:0;padding:96px;background:#000;color:#fff;font:48px sans-serif">' +
          '<div style="width:400px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">A very long single line that ellipsizes</div>' +
          '<div style="width:400px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">A long paragraph that wraps over many lines and is clamped to two</div>' +
          "</div>",
      ),
      display: tv,
    });
    expect(codes(lint, "error")).toEqual([]);
    expect(codes(lint, "warning")).toContain("truncated_text");
  }, 30000);

  it("warns, without blocking, about dead space and the overscan margin", async () => {
    const { lint } = await renderPreview({
      component: component(
        "html",
        '<div style="color:#fff;font:64px sans-serif;margin:8px">Corner</div>',
      ),
      display: tv,
    });
    expect(lint.passed).toBe(true);
    expect(codes(lint, "warning")).toEqual(
      expect.arrayContaining([
        "dead_space",
        "outside_title_safe",
        "sparse_layout",
      ]),
    );
  }, 30000);

  it("reports a broken inline image; a blank draft fails rendering outright", async () => {
    // The renderer itself rejects an empty paint; the gate maps that worker
    // failure to isolated_render_failed (see quality-gate.test.ts).
    await expect(
      renderPreview({
        component: component("html", "<div></div>"),
        display: tv,
      }),
    ).rejects.toThrow("isolated rendering");
    const broken = await renderPreview({
      component: component(
        "html",
        '<img src="data:image/png;base64,AAAA" style="width:400px;height:300px"><p style="color:#fff;font-size:48px">Caption</p>',
      ),
      display: tv,
    });
    expect(codes(broken.lint, "error")).toEqual(["broken_image"]);
  }, 30000);

  it("does not grade text size against a panel instead of the TV", async () => {
    const { lint } = await renderPreview({
      component: component(
        "html",
        '<div style="color:#fff;font-size:20px;padding:40px">Quarter panel label</div>',
      ),
      // Quarter layout: container 960×540 on a 1080p canvas → 20px < 24px warns.
      display: {
        container: { width: 960, height: 540 },
        viewport: { width: 1920, height: 1080 },
        devicePixelRatio: 1,
      },
    });
    expect(codes(lint, "warning")).toContain("text_small");
    expect(codes(lint, "warning")).not.toContain("outside_title_safe");
  }, 30000);

});
