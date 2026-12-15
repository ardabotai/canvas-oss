import { test, expect } from "@playwright/test";

// Only a disposable Chromium profile and our own tab, never a desktop capture.
// Tab capture needs full Chromium: the default headless shell rejects
// getDisplayMedia with NotSupportedError, so the host never starts sharing.
test.use({
  channel: "chromium",
  launchOptions: {
    args: [
      "--auto-accept-this-tab-capture",
      "--enable-usermedia-screen-capturing",
    ],
  },
});
for (const forceRelay of [false, true]) {
  test(
    (forceRelay ? "relay: " : "preferred: ") +
      "a confirmed computer renders the paired canvas and host loss restores local state",
    async ({ page, request, browser, browserName, baseURL }) => {
      test.skip(
        browserName !== "chromium" ||
          !baseURL ||
          !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL),
        "isolated local capture only",
      );
      await page.goto("/");
      await expect(page.locator(".qr")).toBeVisible();
      const code = new URL(
        (await page.locator(".pair-link").getAttribute("href"))!,
      ).hash.slice(1);
      const grant = await (
        await request.post("/control/claim_canvas", { data: { code } })
      ).json();
      const token = grant.result.controlToken;
      const invoke = async (name: string, data = {}) =>
        (
          await request.post("/control/" + name, {
            headers: { Authorization: "Bearer " + token },
            data,
          })
        ).json();
      const call = async (name: string, data = {}) => {
        const response = await invoke(name, data);
        expect(response.ok, response.error?.code).toBe(true);
        return response.result;
      };
      const mutate = async (name: string, args: Record<string, unknown>) =>
        call(name, {
          operationID: crypto.randomUUID(),
          expectedRevision: (await call("get_canvas")).revision,
          ...args,
        });
      const host = await browser.newPage({
        viewport: { width: 1280, height: 720 },
      });
      try {
        await expect(page.locator(".connected-empty")).toBeVisible();
        const initial = await call("get_canvas");
        expect(initial.rendering.mode).toBe("direct");
        expect((await call("list_rendering_hosts")).hosts).toHaveLength(0);
        const source =
          '<style>body{display:grid;place-items:center;height:100vh;background:#227755}</style><button onclick="this.textContent=42">Hello</button>';
        const draft = await mutate("prepare_draft", {
          action: "create",
          title: "Streaming fixture",
          format: "html",
          source,
        });
        await expect(page.locator(".component-frame")).toHaveCount(0);
        if (process.env.NOVA_PREVIEW_WORKER_URL) {
          const screenshot = await call("screenshot_draft", {
            draftID: draft.draftID,
            expectedVersion: draft.version,
          });
          expect(screenshot.image.startsWith("iVBOR")).toBe(true);
          expect(screenshot.lint.errors).toBe(0);
        }
        const created = await mutate("publish_draft", {
          draftID: draft.draftID,
          version: draft.version,
          review: "structural",
        });
        if (process.env.NOVA_PREVIEW_WORKER_URL)
          expect(created.quality.checked).toBe(true);
        expect(created.receipt).toBe("paint");
        const componentID = created.focusedID;
        // A paired agent cannot approve the switch or see a link on its own.
        if (!forceRelay) {
          await mutate("set_rendering_mode", { mode: "stream" });
          await page.getByRole("button", { name: "Close rendering" }).click();
          expect((await call("get_rendering_status")).phase).toBe("direct");
          await expect(page.locator(".component-frame")).toBeVisible();
        }
        const mode = await mutate("set_rendering_mode", { mode: "stream" });
        expect(mode.request).toBe("awaiting_user");
        await page
          .getByRole("button", { name: /stream from a computer/ })
          .click();
        const link = await page
          .getByLabel("Private computer link")
          .inputValue();
        if (forceRelay)
          await host.addInitScript(() => {
            Object.defineProperty(window, "RTCPeerConnection", {
              value: undefined,
            });
          });
        await host.goto(link);
        const pin = await host.locator("strong").innerText();
        expect(new URL(host.url()).hash.length).toBe(0);
        expect(await host.locator(".component-frame").count()).toBe(0);
        await page.locator('input[name="pin"]').fill(pin);
        await page.getByText("confirm and share canvas").click();
        await expect(page.locator(".component-frame")).toBeVisible();
        await host.getByText("share this tab", { exact: true }).click();
        const video = page.locator("video.render-video");
        await expect(video).toBeVisible({ timeout: 22000 });
        await expect(page.locator(".component-frame")).toHaveCount(0);
        const live = await call("get_rendering_status");
        expect(live.phase).toBe("live");
        expect(["relay", "webrtc"]).toContain(live.transport);
        if (forceRelay) expect(live.transport).toBe("relay");
        // A still dashboard must keep decoding past the stall deadline.
        await expect
          .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), {
            timeout: 18000,
          })
          .toBeGreaterThan(10);
        await page.mouse.move(24, 48);
        await video.click({ timeout: 3500 });
        await expect(
          host.frameLocator(".component-frame").locator("button"),
        ).toHaveText("42");
        // A definite selector error must not lock out the next command.
        const missing = await invoke("inspect", {
          operationID: crypto.randomUUID(),
          expectedRevision: (await call("get_canvas")).revision,
          componentID,
          expectedComponentVersion: 1,
          selector: "#missing",
        });
        expect(missing.error?.code).toBe("script_error");
        const result = await mutate("execute_script", {
          componentID,
          script:
            'console.warn("stream diagnostic"); return document.querySelector("button").textContent',
        });
        expect(result.value).toBe("42");
        await expect
          .poll(async () => {
            const { entries } = await call("get_console", { componentID });
            return entries.some(
              (entry: { level: string; message: string; version: number }) =>
                entry.level === "warn" &&
                entry.message === "stream diagnostic" &&
                entry.version === 1,
            );
          })
          .toBe(true);
        await mutate("set_component_data", {
          componentID,
          data: { name: "updated" },
        });
        await mutate("update_component", {
          componentID,
          title: "Next",
          format: "html",
          source: "<main>Second version</main>",
        });
        await expect(
          host.frameLocator(".component-frame").locator("main"),
        ).toHaveText("Second version");
        await host.close();
        await expect(
          page.frameLocator(".component-frame").locator("main"),
        ).toHaveText("Second version");
        const final = await call("get_canvas");
        expect(final.canvasID).toBe(initial.canvasID);
        expect(final.rendering.mode).toBe("direct");
        expect((await call("read_component", { componentID })).data.name).toBe(
          "updated",
        );
      } finally {
        await host.close();
        await call("disconnect_canvas").catch(() => {});
      }
    },
  );
}
