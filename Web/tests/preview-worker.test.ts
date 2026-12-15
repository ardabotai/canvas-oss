import { expect, it } from "vitest";
import { renderPreview } from "../preview-worker/render.mjs";
import { PNG } from "pngjs";
import { randomUUID } from "node:crypto";
const display = { container: { width: 800, height: 450 }, devicePixelRatio: 1 };
const component = (format: string, source: string) => ({
  id: randomUUID(),
  title: "Preview",
  version: 1,
  format,
  source,
  state: {},
  stateRevision: 0,
  data: {},
});
it("renders HTML and React with the shared renderer, blocking external requests", async () => {
  for (const c of [
    component(
      "html",
      '<h1>Welcome to Canvas</h1><script>fetch("http://127.0.0.1:22/private").catch(()=>{});</script>',
    ),
    component(
      "react",
      "export default function App(){return <h1>Welcome to Canvas</h1>}",
    ),
  ]) {
    const result = await renderPreview({ component: c, display });
    expect(result.image).toMatch(/^iVBOR/);
    expect(result.width).toBe(800);
    expect(result.limitations).toContain("not the live TV");
  }
}, 30000);
it("rejects resource-exhausting image dimensions", async () => {
  await expect(
    renderPreview({
      component: component("html", "<h1>Hello</h1>"),
      display: {
        container: { width: 99999, height: 99999 },
        devicePixelRatio: 4,
      },
    }),
  ).rejects.toThrow("dimensions");
});
it("terminates an infinite script and can render a subsequent job", async () => {
  const start = Date.now();
  await expect(
    renderPreview({
      component: component("html", "<script>while(true){}</script>"),
      display,
    }),
  ).rejects.toThrow();
  expect(Date.now() - start).toBeLessThan(16000);
  const result = await renderPreview({
    component: component("html", "<h1>Recovered</h1>"),
    display,
  });
  expect(result.image).toMatch(/^iVBOR/);
}, 25000);

it("captures the full container height rather than a default 150px iframe", async () => {
  const result = await renderPreview({
    component: component(
      "html",
      '<div style="position:fixed;inset:0;background:#00ff00"><h1>Full screen</h1></div>',
    ),
    display,
  });
  const png = PNG.sync.read(Buffer.from(result.image, "base64"));
  for (const y of [200, 440]) {
    const offset = (y * png.width + 400) * 4;
    expect([...png.data.subarray(offset, offset + 3)]).toEqual([0, 255, 0]);
  }
});
