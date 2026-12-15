import { test, expect, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";

async function ready(page: Page) {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller)
      await new Promise<void>((resolve) =>
        navigator.serviceWorker.addEventListener(
          "controllerchange",
          () => resolve(),
          { once: true },
        ),
      );
  });
}

test("PWA manifest, icons and service worker are served with installable metadata", async ({
  page,
  request,
  browserName,
}) => {
  await ready(page);
  const manifestURL = await page
    .locator('link[rel="manifest"]')
    .getAttribute("href");
  const manifest = await (await request.get(manifestURL!)).json();
  expect(manifest).toMatchObject({
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    name: "canvas",
  });
  for (const icon of manifest.icons) {
    const result = await request.get(icon.src);
    expect(result.ok()).toBe(true);
    expect(result.headers()["content-type"]).toContain("image/png");
  }
  const sw = await request.get("/sw.js");
  expect(sw.headers()["cache-control"]).toContain("no-store");
  expect(sw.headers()["content-type"]).toContain("javascript");
  expect(
    await page
      .locator('meta[name="mobile-web-app-capable"]')
      .getAttribute("content"),
  ).toBe("yes");
  if (browserName === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.enable");
    await expect
      .poll(
        async () =>
          (await cdp.send("Page.getInstallabilityErrors")).installabilityErrors,
      )
      .toEqual([]);
    await cdp.detach();
  }
});

test("install canvas only prompts on request and handles dismissal and installation", async ({
  page,
}) => {
  await ready(page);
  // The native OS install dialog cannot be automated in headless browsers.
  // Exercise our browser-event handling separately from actual installability above.
  const offer = async (outcome: "accepted" | "dismissed") =>
    page.evaluate((outcome) => {
      const event = new Event("beforeinstallprompt", { cancelable: true });
      Object.assign(event, {
        prompt: async () => {
          document.body.dataset.prompted = "yes";
        },
        userChoice: Promise.resolve({ outcome }),
      });
      window.dispatchEvent(event);
    }, outcome);
  await offer("dismissed");
  await expect(page.locator("body")).not.toHaveAttribute("data-prompted");
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await page.getByRole("button", { name: "install canvas", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-prompted", "yes");
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "install canvas", exact: true }),
  ).toBeVisible();
  await offer("accepted");
  await page.getByRole("button", { name: "install canvas", exact: true }).click();
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "install canvas", exact: true }),
  ).toHaveCount(0);
});

test("installed windows omit installation controls", async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const result = original(query);
      if (query === "(display-mode: standalone)")
        Object.defineProperty(result, "matches", { value: true });
      return result;
    };
  });
  await ready(page);
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "install canvas", exact: true }),
  ).toHaveCount(0);
});

test("browsers without an install prompt get manual installation guidance", async ({
  page,
  browserName,
}) => {
  await page.addInitScript(() => {
    // Prevent Chromium's real offer from reaching our handler for this fallback test.
    window.addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    });
  });
  await ready(page);
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await page.getByRole("button", { name: "install canvas", exact: true }).click();
  await expect(page.locator(".notice")).toContainText(
    browserName === "webkit" ? "Add to Home Screen" : "browser’s menu",
  );
  await expect(page.locator(".qr")).toBeVisible();
});

test("offline launches show a retry screen without caching or replaying control requests", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName === "webkit",
    "WebKit offline emulation rejects service-worker navigation (playwright#42775); actual origin outage is tested separately.",
  );
  await ready(page);
  await page.evaluate(() =>
    fetch("/control/pairing_status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "invalid" }),
    }),
  );
  const paths = await page.evaluate(async () => {
    const cache = await caches.open("nova-offline-v3");
    return (await cache.keys()).map((request) => new URL(request.url).pathname);
  });
  expect(paths.sort()).toEqual(
    [
      "/brand/canvas/fonts/FragmentMono.woff2",
      "/brand/canvas/mark.svg",
      "/offline.html",
      "/offline.js",
      "/renderer/frame.js",
      "/renderer/frame.css",
      "/renderer/tokens.css",
      "/renderer/esbuild.wasm",
    ].sort(),
  );
  await context.setOffline(true);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "You’re offline" }),
  ).toBeVisible();
  await expect(page.locator(".qr")).toHaveCount(0);
  const result = await page.evaluate(async () => {
    try {
      await fetch("/control/pairing_status", { method: "POST", body: "{}" });
      return "unexpected success";
    } catch {
      return "network failure";
    }
  });
  expect(result).toBe("network failure");
  await context.setOffline(false);
  await page.getByRole("link", { name: "Try again" }).click();
  await expect(page.locator(".qr")).toBeVisible();
});

test("service worker recovers from a real origin outage in desktop and mobile engines", async ({
  page,
}) => {
  // A separate origin lets us drop network traffic without interrupting the shared
  // integration server. Serve the actual shipped worker and offline document.
  const worker = await readFile(new URL("../public/sw.js", import.meta.url));
  const offline = await readFile(
    new URL("../public/offline.html", import.meta.url),
  );
  const assets = new Map(
    await Promise.all(
      [
        "/offline.js",
        "/renderer/frame.js",
        "/renderer/frame.css",
        "/renderer/tokens.css",
        "/renderer/esbuild.wasm",
      ].map(
        async (path) =>
          [
            path,
            await readFile(new URL("../public" + path, import.meta.url)),
          ] as const,
      ),
    ),
  );
  let unavailable = false;
  const server = createServer((req, res) => {
    if (unavailable) {
      req.socket.destroy();
      return;
    }
    const asset = assets.get(req.url || "");
    if (asset) {
      res.setHeader(
        "Content-Type",
        req.url!.endsWith(".js")
          ? "application/javascript"
          : req.url!.endsWith(".css")
            ? "text/css"
            : "application/wasm",
      );
      res.end(asset);
      return;
    }
    res.setHeader(
      "Content-Type",
      req.url === "/sw.js" ? "application/javascript" : "text/html",
    );
    res.end(
      req.url === "/sw.js"
        ? worker
        : req.url === "/offline.html"
          ? offline
          : '<h1>Online canvas fixture</h1><script>navigator.serviceWorker.register("/sw.js")</script>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await page.goto(origin);
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller)
        await new Promise<void>((resolve) =>
          navigator.serviceWorker.addEventListener(
            "controllerchange",
            () => resolve(),
            { once: true },
          ),
        );
    });
    unavailable = true;
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "You’re offline" }),
    ).toBeVisible();
    expect(
      await page.evaluate(async () => {
        try {
          await fetch("/control/get_canvas", { method: "POST", body: "{}" });
          return "unexpected success";
        } catch {
          return "network failure";
        }
      }),
    ).toBe("network failure");
    unavailable = false;
    await page.getByRole("link", { name: "Try again" }).click();
    await expect(
      page.getByRole("heading", { name: "Online canvas fixture" }),
    ).toBeVisible();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
