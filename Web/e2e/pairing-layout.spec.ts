import { test, expect } from "@playwright/test";
import { PNG } from "pngjs";
import jsQR from "jsqr";

for (const colorScheme of ["light", "dark"] as const) {
  test(`pairing overlays keep light text on dark panels in ${colorScheme} mode`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined });
    });
    await page.goto("/");
    await page.getByRole("button", { name: "copy instructions" }).click();
    const lightText = "rgb(255, 255, 255)";
    await expect
      .soft(page.getByText(/copy unavailable/))
      .toHaveCSS("color", lightText);
    await page.getByRole("button", { name: "Dismiss error" }).click();

    await page.getByRole("button", { name: "Canvas controls" }).click();
    const menu = page.getByRole("dialog", { name: "Canvas controls" });
    await expect(menu).toHaveCSS("background-color", "rgb(21, 21, 21)");
    const components = menu.getByRole("button", { name: "Components" });
    await expect.soft(components).toHaveCSS("color", lightText);
    await components.click();
    await expect(page.getByRole("dialog", { name: "Components" })).toHaveCSS(
      "color",
      lightText,
    );
  });
}

test("pairing instructions and controls fit phones through 4K without clipping", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "copy instructions" }),
  ).toBeVisible();
  await expect(page.locator(".pair-link")).toBeHidden();
  await page.locator(".pair-more summary").click();
  await expect(page.locator(".pair-link")).toBeVisible();
  await expect(page.locator(".pair-countdown")).toContainText("new code in");
  await page.locator(".pair-more summary").click();
  for (const [width, height] of [
    [320, 480],
    [320, 568],
    [360, 640],
    [375, 667],
    [390, 844],
    [430, 932],
    [568, 320],
    [667, 375],
    [844, 390],
    [1024, 600],
    [768, 1024],
    [1024, 768],
    [1280, 720],
    [1440, 900],
    [1920, 1080],
    [3840, 2160],
  ]) {
    await page.setViewportSize({ width, height });
    const boxes = await page
      .locator(
        ".pairing h1,.qr,.pair-invitation,.pair-instruction,.copy,.pair-more summary",
      )
      .evaluateAll((elements) => {
        const bottom = document
          .querySelector("footer")!
          .getBoundingClientRect().top;
        return elements.map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            name: element.className || element.tagName,
            fits:
              rect.width > 0 &&
              rect.height > 0 &&
              rect.left >= 0 &&
              rect.top >= 0 &&
              rect.right <= innerWidth &&
              rect.bottom <= bottom,
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          };
        });
      });
    for (const box of boxes)
      expect(
        box.fits,
        `${width}x${height}: ${box.name} ${JSON.stringify(box)}`,
      ).toBe(true);
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i],
          b = boxes[j];
        expect(
          a.right <= b.left ||
            b.right <= a.left ||
            a.bottom <= b.top ||
            b.bottom <= a.top,
          `${width}x${height}: ${a.name} overlaps ${b.name}`,
        ).toBe(true);
      }
    if (
      (width === 320 && height === 480) ||
      (width === 568 && height === 320)
    ) {
      const png = PNG.sync.read(await page.locator(".qr").screenshot());
      const qr = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
      const link = await page.locator(".pair-link").getAttribute("href");
      expect(
        qr?.data === link,
        `QR matches the link at ${width}x${height}`,
      ).toBe(true);
    }
  }
});

test("copied instructions target the same browser and short guide as the QR", async ({
  page,
}) => {
  // Keep the disposable grant inside this browser context, off the OS clipboard.
  await page.addInitScript(() => {
    let value = "";
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          value = text;
        },
        readText: async () => value,
      },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "copy instructions" }).click();
  const valid = await page.evaluate(async () => {
    const link = document.querySelector<HTMLAnchorElement>(".pair-link")!;
    const text = await navigator.clipboard.readText();
    return (
      link.hash.length > 1 &&
      text.includes(link.href) &&
      text.includes("Read " + link.origin + "/agent ") &&
      text.includes(link.origin + "/SKILL.md")
    );
  });
  expect(valid).toBe(true);
});
