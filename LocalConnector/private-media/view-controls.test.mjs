import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { takeoverHTML } from "./ui.mjs";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ||
    "../../Web/node_modules/@playwright/test/index.mjs"
);

test("private view pinch/pan coordinates, lifecycle and host-scroll separation in real Chromium", async () => {
  const inputs = [];
  let sourceWidth = 960,
    sourceHeight = 540;
  const server = createServer(async (req, res) => {
    if (req.url === "/") {
      res.setHeader("content-type", "text/html");
      return res.end(takeoverHTML);
    }
    if (req.url === "/private/frame") {
      res.setHeader("content-type", "image/svg+xml");
      return res.end(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${sourceWidth}" height="${sourceHeight}"><rect width="100%" height="100%" fill="purple"/></svg>`,
      );
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/private/input") inputs.push(JSON.parse(body));
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.NOVA_HOST_CHROME || "/usr/bin/chromium",
      args: ["--mute-audio"],
    });
    const page = await browser.newPage({
      viewport: { width: 402, height: 874 },
      hasTouch: true,
      isMobile: true,
    });
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.addStyleTag({ content: "#view{flex:0 0 226px !important}" });
    await page.waitForFunction(
      () => document.querySelector("#screen").naturalWidth > 0,
    );
    const scheduling = await page.evaluate(async () => {
      view.reset();
      const v = document.querySelector("#view"),
        image = document.querySelector("#screen"),
        r = v.getBoundingClientRect();
      const touches = (points) =>
        points.map(
          ([x, y, id]) =>
            new Touch({
              identifier: id,
              target: v,
              clientX: r.left + x,
              clientY: r.top + y,
            }),
        );
      const send = (type, points) =>
        v.dispatchEvent(
          new TouchEvent(type, {
            touches: touches(points),
            changedTouches: touches(points),
            cancelable: true,
          }),
        );
      const frame = () =>
        new Promise((resolve) => requestAnimationFrame(resolve));
      await frame();
      await frame();
      const initialImage = image.getBoundingClientRect();
      const anchor = (r.left + 200 - initialImage.left) / initialImage.width;
      let writes = 0;
      const observer = new MutationObserver(
        (records) => (writes += records.length),
      );
      observer.observe(image, { attributes: true, attributeFilter: ["style"] });
      send("touchstart", [
        [160, 100, 0],
        [240, 100, 1],
      ]);
      for (let n = 1; n <= 20; n++)
        send("touchmove", [
          [160 - n, 100, 0],
          [240 + 3 * n, 100, 1],
        ]);
      const before = Number(v.dataset.zoom),
        statusDuring = document.querySelector("#view-status").textContent;
      await frame();
      await Promise.resolve();
      const painted = Number(v.dataset.zoom),
        p = image.getBoundingClientRect();
      const anchorError = Math.abs(p.left + anchor * p.width - (r.left + 220));
      const coalescedWrites = writes;
      send("touchend", [[140, 100, 0]]);
      const panBefore = image.getBoundingClientRect().left;
      send("touchmove", [[160, 100, 0]]);
      await frame();
      const panDelta = image.getBoundingClientRect().left - panBefore;
      send("touchend", []);
      view.reset();
      send("touchstart", [
        [150, 100, 0],
        [250, 100, 1],
      ]);
      send("touchmove", [
        [-300, 100, 0],
        [700, 100, 1],
      ]);
      await frame();
      const atLimit = Number(v.dataset.zoom);
      send("touchmove", [
        [-250, 100, 0],
        [650, 100, 1],
      ]);
      await frame();
      const reversed = Number(v.dataset.zoom);
      send("touchmove", [
        [120, 100, 0],
        [280, 100, 1],
      ]);
      view.reset();
      await frame();
      const afterReset = Number(v.dataset.zoom),
        busy = view.busy();
      const originalViewport = window.visualViewport;
      send("touchstart", [
        [160, 100, 0],
        [240, 100, 1],
      ]);
      send("touchmove", [
        [120, 100, 0],
        [280, 100, 1],
      ]);
      await frame();
      const scaleBeforeOrigin = Number(v.dataset.zoom);
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: {
          width: innerWidth,
          height: innerHeight,
          pageTop: 40,
          pageLeft: 10,
        },
      });
      window.dispatchEvent(new Event("resize"));
      await frame();
      const busyAfterOrigin = view.busy(),
        scaleAfterOrigin = Number(v.dataset.zoom);
      send("touchend", []);
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: originalViewport,
      });
      window.dispatchEvent(new Event("resize"));
      view.reset();
      await frame();
      observer.disconnect();
      return {
        scaleBeforeOrigin,
        scaleAfterOrigin,
        busyAfterOrigin,
        before,
        statusDuring,
        painted,
        anchorError,
        coalescedWrites,
        panDelta,
        atLimit,
        reversed,
        afterReset,
        busy,
      };
    });
    assert.equal(scheduling.before, 1, "burst is deferred to animation frame");
    assert.equal(scheduling.painted, 2);
    assert.equal(scheduling.coalescedWrites, 1);
    assert.equal(
      scheduling.statusDuring,
      "View 100%",
      "no live-region churn while moving",
    );
    assert.ok(
      scheduling.anchorError < 0.1,
      "midpoint anchor remains under fingers",
    );
    assert.ok(
      Math.abs(scheduling.panDelta - 20) < 0.1,
      "remaining finger continues panning",
    );
    assert.equal(scheduling.atLimit, 4);
    assert.ok(
      Math.abs(scheduling.reversed - 3.6) < 0.001,
      "reversing at limit has no dead zone",
    );
    assert.equal(scheduling.scaleBeforeOrigin, scheduling.scaleAfterOrigin);
    assert.equal(
      scheduling.busyAfterOrigin,
      false,
      "viewport origin motion cancels stale gesture",
    );
    assert.equal(scheduling.afterReset, 1);
    assert.equal(scheduling.busy, false);
    assert.equal(
      inputs.length,
      0,
      "gesture transitions/reset never send host input",
    );
    const cdp = await page.context().newCDPSession(page);
    const box = await page.locator("#view").boundingBox();
    const point = (x, y, id = 0) => ({ x: box.x + x, y: box.y + y, id });
    const touch = (type, points) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
    assert.equal(
      await page.locator("#zoom-in,#zoom-out,#reset-view").count(),
      0,
    );
    const pinch = async (factor) => {
      await page.locator("#view").scrollIntoViewIfNeeded();
      const r = await page.locator("#view").boundingBox(),
        cx = r.x + r.width / 2,
        cy = r.y + r.height / 2;
      await touch("touchStart", [
        { x: cx - 30, y: cy, id: 0 },
        { x: cx + 30, y: cy, id: 1 },
      ]);
      await touch("touchMove", [
        { x: cx - 30 * factor, y: cy, id: 0 },
        { x: cx + 30 * factor, y: cy, id: 1 },
      ]);
      await touch("touchEnd", []);
    };
    const zoom = () =>
      page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() =>
              resolve(Number(document.querySelector("#view").dataset.zoom)),
            ),
          ),
      );
    await touch("touchStart", [point(150, 100, 0), point(250, 100, 1)]);
    await touch("touchMove", [point(75, 100, 0), point(325, 100, 1)]);
    assert.ok(Math.abs((await zoom()) - 2.5) < 0.02);
    await touch("touchEnd", []);
    assert.equal(inputs.length, 0, "pinch must not send a host action");
    const before = await page.locator("#screen").boundingBox();
    await touch("touchStart", [point(200, 100)]);
    await touch("touchMove", [point(260, 140)]);
    await touch("touchEnd", []);
    const after = await page.locator("#screen").boundingBox();
    assert.ok(
      after.x > before.x && after.y > before.y,
      "zoomed drag pans screenshot",
    );
    assert.equal(inputs.length, 0, "pan must not scroll host");
    // Both visible edges map through the transformed image back into host coordinates.
    for (const [px, py] of [
      [8, 8],
      [box.width - 8, box.height - 8],
    ]) {
      const r = await page.locator("#screen").boundingBox();
      await page.touchscreen.tap(box.x + px, box.y + py);
      await page.waitForTimeout(50);
      const actual = inputs.at(-1);
      assert.equal(actual.action, "tap");
      assert.ok(Math.abs(actual.x - (box.x + px - r.x) / r.width) < 0.005);
      assert.ok(Math.abs(actual.y - (box.y + py - r.y) / r.height) < 0.005);
    }
    // Over-pan in both directions clamps to image edges, with no host input.
    for (const [endX, endY] of [
      [1800, 1800],
      [-1800, -1800],
    ]) {
      const n = inputs.length;
      await touch("touchStart", [point(200, 100)]);
      await touch("touchMove", [point(endX, endY)]);
      await touch("touchEnd", []);
      const r = await page.locator("#screen").boundingBox();
      assert.ok(r.x <= box.x + 0.1 && r.y <= box.y + 0.1);
      assert.ok(
        r.x + r.width >= box.x + box.width - 0.1 &&
          r.y + r.height >= box.y + box.height - 0.1,
      );
      assert.equal(inputs.length, n);
    }
    // Pinch inward is local too, and cannot shrink below the fitted view.
    await touch("touchStart", [point(60, 100, 0), point(340, 100, 1)]);
    await touch("touchMove", [point(180, 100, 0), point(220, 100, 1)]);
    await touch("touchEnd", []);
    assert.equal(await zoom(), 1);
    const count = inputs.length;
    await touch("touchStart", [point(150, 100, 0)]);
    await touch("touchStart", [point(150, 100, 0), point(250, 100, 1)]);
    await touch("touchEnd", [point(150, 100, 0)]);
    await touch("touchMove", [point(180, 120, 0)]);
    await touch("touchEnd", []);
    assert.equal(
      inputs.length,
      count,
      "remaining finger after pinch never clicks/scrolls",
    );
    // Reach both scale bounds using pinch alone.
    await pinch(10);
    assert.equal(await zoom(), 4);
    await pinch(0.1);
    assert.equal(await zoom(), 1);
    await touch("touchStart", [point(200, 180)]);
    await touch("touchMove", [point(200, 60)]);
    await touch("touchEnd", []);
    await page.waitForTimeout(50);
    assert.equal(inputs.at(-1).action, "scroll");
    assert.ok(inputs.at(-1).delta > 0);
    await pinch(1.5);
    assert.equal(await zoom(), 1.5);
    await page.locator("#up").click();
    await page.waitForTimeout(50);
    assert.deepEqual(inputs.at(-1), { action: "scroll", delta: -300 });
    await page.locator("#typing").fill("synthetic-paste");
    await page.locator("#send").click();
    await page.waitForTimeout(50);
    assert.deepEqual(inputs.at(-1), {
      action: "text",
      text: "synthetic-paste",
    });
    await pinch(0.1);
    assert.equal(await zoom(), 1);
    await pinch(1.5);
    await page.setViewportSize({ width: 874, height: 402 });
    assert.equal(await zoom(), 1.5, "rotation preserves zoom");
    await pinch(1.5);
    await page.reload();
    await page.waitForFunction(
      () => document.querySelector("#screen").naturalWidth > 0,
    );
    assert.equal(await zoom(), 1);
    await pinch(1.5);
    // Real responsive layout: portrait/landscape sources, repeated rotation and keyboard-sized viewport.
    for (const dims of [
      [960, 540],
      [540, 960],
    ]) {
      [sourceWidth, sourceHeight] = dims;
      await page.reload();
      await page.waitForFunction(
        ([w, h]) =>
          document.querySelector("#screen").naturalWidth === w &&
          document.querySelector("#screen").naturalHeight === h,
        dims,
      );
      for (const viewport of [
        { width: 402, height: 874 },
        { width: 874, height: 402 },
        { width: 402, height: 874 },
        { width: 402, height: 390 },
        { width: 402, height: 250 },
        { width: 874, height: 200 },
      ]) {
        await page.setViewportSize(viewport);
        await page.evaluate(
          () =>
            new Promise((r) =>
              requestAnimationFrame(() => requestAnimationFrame(r)),
            ),
        );
        await pinch(0.1);
        const fitted = await page.locator("#screen").boundingBox(),
          area = await page.locator("#view").boundingBox();
        assert.ok(
          Math.abs(fitted.width / fitted.height - sourceWidth / sourceHeight) <
            0.01,
        );
        assert.ok(
          fitted.x >= area.x - 0.1 &&
            fitted.y >= area.y - 0.1 &&
            fitted.x + fitted.width <= area.x + area.width + 0.1 &&
            fitted.y + fitted.height <= area.y + area.height + 0.1,
          "fit never crops",
        );
        assert.ok(
          Math.abs(fitted.width - area.width) < 1 ||
            Math.abs(fitted.height - area.height) < 1,
          "fit uses limiting dimension",
        );
        const n = inputs.length;
        await page.touchscreen.tap(
          fitted.x + fitted.width * 0.35,
          fitted.y + fitted.height * 0.65,
        );
        await page.waitForTimeout(30);
        assert.equal(inputs.length, n + 1);
        assert.ok(
          Math.abs(inputs.at(-1).x - 0.35) < 0.01 &&
            Math.abs(inputs.at(-1).y - 0.65) < 0.01,
        );
        // Letterboxed padding must not click the nearest host edge.
        const letterboxCount = inputs.length;
        if (fitted.width < area.width - 4)
          await page.touchscreen.tap(area.x + 1, area.y + area.height / 2);
        else if (fitted.height < area.height - 4)
          await page.touchscreen.tap(area.x + area.width / 2, area.y + 1);
        await page.waitForTimeout(20);
        assert.equal(inputs.length, letterboxCount);
        await pinch(2);
        const panArea = await page.locator("#view").boundingBox(),
          px = panArea.x + panArea.width / 2,
          py = panArea.y + panArea.height / 2;
        await touch("touchStart", [{ x: px, y: py, id: 0 }]);
        await touch("touchMove", [{ x: px + 25, y: py - 25, id: 0 }]);
        await touch("touchEnd", []);
        const beforeCenter = await page.evaluate(() => {
          const a = document.querySelector("#view").getBoundingClientRect(),
            b = document.querySelector("#screen").getBoundingClientRect();
          return [
            (a.x + a.width / 2 - b.x) / b.width,
            (a.y + a.height / 2 - b.y) / b.height,
          ];
        });
        const rotated = { width: viewport.height, height: viewport.width };
        await page.setViewportSize(rotated);
        await page.evaluate(
          () =>
            new Promise((r) =>
              requestAnimationFrame(() => requestAnimationFrame(r)),
            ),
        );
        assert.ok(
          Math.abs((await zoom()) - 2) < 0.01,
          "zoom survives orientation/keyboard dimensions",
        );
        const afterGeometry = await page.evaluate(() => {
          const a = document.querySelector("#view").getBoundingClientRect(),
            b = document.querySelector("#screen").getBoundingClientRect();
          return {
            u: (a.x + a.width / 2 - b.x) / b.width,
            v: (a.y + a.height / 2 - b.y) / b.height,
            minU: a.width / (2 * b.width),
            minV: a.height / (2 * b.height),
          };
        });
        const expected = (n, min) =>
          min >= 0.5 ? 0.5 : Math.max(min, Math.min(1 - min, n));
        assert.ok(
          Math.abs(
            afterGeometry.u - expected(beforeCenter[0], afterGeometry.minU),
          ) < 0.01 &&
            Math.abs(
              afterGeometry.v - expected(beforeCenter[1], afterGeometry.minV),
            ) < 0.01,
          "panned region preserved unless bounds require clamping",
        );
        const imageNow = await page.locator("#screen").boundingBox(),
          areaNow = await page.locator("#view").boundingBox();
        const tapX =
          (Math.max(imageNow.x, areaNow.x) +
            Math.min(imageNow.x + imageNow.width, areaNow.x + areaNow.width)) /
          2;
        const tapY =
          (Math.max(imageNow.y, areaNow.y) +
            Math.min(
              imageNow.y + imageNow.height,
              areaNow.y + areaNow.height,
            )) /
          2;
        await page.touchscreen.tap(tapX, tapY);
        await page.waitForTimeout(20);
        assert.ok(
          Math.abs(inputs.at(-1).x - (tapX - imageNow.x) / imageNow.width) <
            0.01 &&
            Math.abs(inputs.at(-1).y - (tapY - imageNow.y) / imageNow.height) <
              0.01,
          "rotated panned tap maps correctly",
        );
        await page.locator("#typing").fill("synthetic orientation");
        await page.locator("#send").click();
        await page.waitForTimeout(30);
        assert.equal(inputs.at(-1).text, "synthetic orientation");
        for (const id of ["send", "enter", "done", "cancel"]) {
          assert.ok(
            await page.locator("#" + id).evaluate((e) => {
              const r = e.getBoundingClientRect();
              const hit = document.elementFromPoint(
                r.x + r.width / 2,
                r.y + r.height / 2,
              );
              return (
                r.y >= 0 &&
                r.bottom <= innerHeight &&
                !!hit &&
                (hit === e || e.contains(hit))
              );
            }),
            id + " remains unobstructed",
          );
        }
        assert.ok(await page.locator("#done").isVisible());
        assert.ok(await page.locator("#cancel").isVisible());
      }
    }
    await page.locator("#cancel").click();
    assert.equal(await zoom(), 1);
    assert.equal(await page.locator("#screen").getAttribute("src"), null);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
