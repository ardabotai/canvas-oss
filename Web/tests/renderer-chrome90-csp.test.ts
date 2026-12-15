import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { expect, it } from "vitest";
import { artifactFor } from "../lib/canvas";
import { diagnosticScript } from "../lib/diagnostics";
import {
  CHROME90_CAST_UA,
  CHROME90_RENDERER_SCRIPT_SRC,
  rendererFrameHTML,
} from "../lib/renderer-frame-csp";

const rendererDir = fileURLToPath(
  new URL("../public/renderer/", import.meta.url),
);
const EMPTY_WASM = [0, 97, 115, 109, 1, 0, 0, 0];

async function withPage<T>(
  run: (page: import("@playwright/test").Page) => Promise<T>,
) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><title>csp</title>");
    return await run(page);
  } finally {
    await browser.close();
  }
}

it("Chrome 90-shaped iframe CSP blocks WASM without unsafe-eval and compiles with it", async () => {
  await withPage(async (page) => {
    const blocked = await page.evaluate(async (bytes) => {
      const iframe = document.createElement("iframe");
      iframe.sandbox.add("allow-scripts");
      const result = await new Promise<{ ok: boolean; message?: string }>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("probe timeout")),
            8000,
          );
          const receive = (event: MessageEvent) => {
            if (
              event.source !== iframe.contentWindow ||
              !event.data?.novaWasmProbe
            )
              return;
            window.removeEventListener("message", receive);
            clearTimeout(timer);
            resolve(event.data);
          };
          window.addEventListener("message", receive);
          document.body.appendChild(iframe);
          iframe.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob: https:"><script>
        WebAssembly.compile(new Uint8Array(${JSON.stringify(bytes)})).then(
          function(){parent.postMessage({novaWasmProbe:true,ok:true},'*')},
          function(e){parent.postMessage({novaWasmProbe:true,ok:false,message:String(e)},'*')}
        );
      </script>`;
        },
      );
      iframe.remove();
      return result;
    }, EMPTY_WASM);
    expect(blocked.ok).toBe(false);
    expect(blocked.message || "").toMatch(
      /Wasm code generation disallowed|WebAssembly/i,
    );

    const allowed = await page.evaluate(
      async ({ bytes, scriptSrc }) => {
        const iframe = document.createElement("iframe");
        iframe.sandbox.add("allow-scripts");
        const result = await new Promise<{ ok: boolean; message?: string }>(
          (resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error("probe timeout")),
              8000,
            );
            const receive = (event: MessageEvent) => {
              if (
                event.source !== iframe.contentWindow ||
                !event.data?.novaWasmProbe
              )
                return;
              window.removeEventListener("message", receive);
              clearTimeout(timer);
              resolve(event.data);
            };
            window.addEventListener("message", receive);
            document.body.appendChild(iframe);
            iframe.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scriptSrc}"><script>
        WebAssembly.compile(new Uint8Array(${JSON.stringify(bytes)})).then(
          function(){parent.postMessage({novaWasmProbe:true,ok:true},'*')},
          function(e){parent.postMessage({novaWasmProbe:true,ok:false,message:String(e)},'*')}
        );
      </script>`;
          },
        );
        iframe.remove();
        return result;
      },
      { bytes: EMPTY_WASM, scriptSrc: CHROME90_RENDERER_SCRIPT_SRC },
    );
    expect(allowed.ok).toBe(true);
  });
}, 30000);

it("paints HTML and React artifacts under Chrome 90 iframe CSP (no wasm-unsafe-eval)", async () => {
  const js = readFileSync(rendererDir + "frame.js", "utf8");
  const css = readFileSync(rendererDir + "frame.css", "utf8");
  const tokens = readFileSync(rendererDir + "tokens.css", "utf8");
  const wasm = readFileSync(rendererDir + "esbuild.wasm");
  const html = rendererFrameHTML({
    js,
    css,
    tokens,
    diagnosticScript,
    userAgent: CHROME90_CAST_UA,
  });
  expect(html).toContain("'unsafe-eval'");
  expect(html).not.toContain("'wasm-unsafe-eval'");

  await withPage(async (page) => {
    const paint = async (format: "html" | "react", source: string) => {
      const component = {
        id: randomUUID(),
        title: "Chrome90",
        format,
        source,
        state: {},
        stateRevision: 0,
        data: {},
        version: 1,
      };
      const payload = {
        artifact: artifactFor(component),
        instanceID: component.id,
        sceneRevision: 1,
        params: {},
        state: { revision: 0, value: {} },
        data: { now: Date.now() },
        active: true,
      };
      const job = {
        frameHTML: html,
        wasmB64: wasm.toString("base64"),
        format,
        payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>,
      };
      return page.evaluate(async (job) => {
        const iframe = document.createElement("iframe");
        iframe.sandbox.add("allow-scripts");
        iframe.style.cssText = "width:400px;height:240px;border:0";
        const binary = Uint8Array.from(atob(job.wasmB64), (c) =>
          c.charCodeAt(0),
        );
        const wasm = binary.buffer;
        const result = await new Promise<{
          status?: string;
          message?: string;
          text?: string;
        }>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("paint timeout")),
            20000,
          );
          const receive = (event: MessageEvent) => {
            if (event.source !== iframe.contentWindow || !event.data?.nova)
              return;
            const m = event.data.message;
            if (m?.type === "ready") {
              iframe.contentWindow?.postMessage(
                {
                  nova: true,
                  type: "init",
                  wasm,
                  format: job.format,
                  payload: job.payload,
                },
                "*",
              );
              return;
            }
            if (m?.type === "render.receipt") {
              window.removeEventListener("message", receive);
              clearTimeout(timer);
              resolve({
                status: m.payload?.status,
                message: m.payload?.message,
                text: m.payload?.renderedText,
              });
            }
          };
          window.addEventListener("message", receive);
          document.body.appendChild(iframe);
          iframe.srcdoc = job.frameHTML;
        });
        iframe.remove();
        return result;
      }, job);
    };

    const htmlPaint = await paint("html", "<h1>Chrome 90 HTML</h1>");
    expect(htmlPaint.status, htmlPaint.message).toBe("paint");

    const reactPaint = await paint(
      "react",
      "export default function App(){return <h1>Chrome 90 React</h1>}",
    );
    expect(reactPaint.status, reactPaint.message).toBe("paint");
    expect(reactPaint.text || "").toContain("Chrome 90 React");
  });
}, 45000);
