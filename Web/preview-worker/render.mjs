import { chromium } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { lintFrame, summarize, THRESHOLDS } from "./lint.mjs";
const base = "https://nova-preview.invalid";
const paths = {
  "/preview.js": new URL("./dist/preview.js", import.meta.url),
  ...Object.fromEntries(
    ["frame.js", "frame.css", "tokens.css", "esbuild.wasm"].map((name) => [
      "/renderer/" + name,
      new URL("../public/renderer/" + name, import.meta.url),
    ]),
  ),
};
const pageHTML =
  '<!doctype html><html><head><style>html,body,#root,.component-surface{margin:0;width:100%;height:100%;overflow:hidden;background:#080808}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><div id="root"></div><script src="/preview.js"></script></body></html>';
export async function renderPreview({ component, display }) {
  const width = display?.container?.width,
    height = display?.container?.height,
    dpr = display?.devicePixelRatio || 1;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 7680 ||
    height > 4320 ||
    dpr < 0.5 ||
    dpr > 4 ||
    width * height * dpr * dpr > 34000000
  )
    throw Error("Unsupported preview dimensions.");
  const server = await chromium.launchServer({
    headless: true,
    args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
  });
  const timer = setTimeout(() => server.process()?.kill("SIGKILL"), 12000);
  try {
    const browser = await chromium.connect(server.wsEndpoint());
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: dpr,
      acceptDownloads: false,
    });
    // Playwright's block script reads navigator.serviceWorker in every
    // document. That getter throws in sandboxed srcdoc frames and polluted
    // draft diagnostics. Hide registration before any page code instead.
    // The fresh context also admits only the bundled main-frame assets.
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "serviceWorker", {
        value: undefined,
        configurable: false,
        writable: false,
      });
    });
    const page = await context.newPage();
    let blocked = 0;
    await context.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (
        req.method() !== "GET" ||
        url.origin !== base ||
        req.frame() !== page.mainFrame()
      ) {
        blocked++;
        return route.abort();
      }
      if (url.pathname === "/")
        return route.fulfill({ contentType: "text/html", body: pageHTML });
      const file = paths[url.pathname];
      if (!file) {
        blocked++;
        return route.abort();
      }
      return route.fulfill({
        contentType: url.pathname.endsWith(".js")
          ? "application/javascript"
          : url.pathname.endsWith(".css")
            ? "text/css"
            : "application/wasm",
        body: await readFile(file),
      });
    });
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    await page.addInitScript(
      (job) => {
        window.__novaPreview = job;
      },
      { component },
    );
    await page.goto(base, { timeout: 5000 });
    await page.waitForFunction(
      () => window.__previewReady || window.__previewError,
      {},
      { timeout: 9000 },
    );
    const status = await page.evaluate(() => ({
      error: window.__previewError,
      diagnostics: window.__previewDiagnostics,
    }));
    if (status.error) throw Error("Draft failed isolated rendering.");
    const png = await page.screenshot({ type: "png", timeout: 2000 });
    if (png.length > 4000000) throw Error("Preview image exceeds size limit.");
    const lint = await lintPage(
      page,
      display,
      width,
      height,
      status.diagnostics,
    );
    return {
      image: png.toString("base64"),
      width,
      height,
      devicePixelRatio: dpr,
      blockedRequests: blocked,
      diagnostics: status.diagnostics,
      lint,
      limitations:
        "Isolated screenshot of this draft, not the live TV. External assets, feeds, embedded media and sockets are blocked. Verify those on the live screen.",
    };
  } finally {
    clearTimeout(timer);
    server.process()?.kill("SIGKILL");
    await server.close().catch(() => {});
  }
}

// The canvas fills the viewport, so viewport height is the TV reference for
// text size; a container smaller than the viewport is a panel, not fullscreen.
async function lintPage(page, display, width, height, diagnostics) {
  const viewport = display?.viewport;
  const referenceHeight =
    Number.isFinite(viewport?.height) && viewport.height > 0
      ? viewport.height
      : height;
  const fullscreen =
    !viewport ||
    (Math.abs(viewport.width - width) <= 2 &&
      Math.abs(viewport.height - height) <= 2);
  const frames = page.frames().filter((frame) => frame !== page.mainFrame());
  const results = [];
  for (const frame of frames) {
    try {
      results.push(
        await frame.evaluate(lintFrame, {
          thresholds: THRESHOLDS,
          referenceHeight,
          fullscreen,
          pageBackground: "rgb(8, 8, 8)",
        }),
      );
    } catch {
      // A frame that navigated or crashed mid-lint yields no findings;
      // an all-failed lint reports blank_render via summarize.
    }
  }
  return summarize(results, diagnostics);
}
