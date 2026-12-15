import { expect, type Locator, type Page } from "@playwright/test";

export async function dismissDisplayIdle(page: Page) {
  const shield = page.locator(".display-idle-shield");
  // Iframe pointer events never reach the top-window idle listener. Dispatch
  // pointer events on window directly — Playwright mouse.move is unreliable on
  // webkit-phone (touch projects), which left .display-idle-shield mounted.
  for (let i = 0; i < 2; i++) {
    const x = 24 + i * 8;
    const y = 24 + i;
    await page.evaluate(
      ({ x, y }) => {
        for (const type of ["pointermove", "pointerdown"] as const) {
          window.dispatchEvent(
            new PointerEvent(type, { clientX: x, clientY: y, bubbles: true }),
          );
        }
      },
      { x, y },
    );
    await expect(shield).toHaveCount(0);
  }
}

async function throughIdle(
  page: Page,
  act: (timeout: number) => Promise<void>,
) {
  await dismissDisplayIdle(page);
  try {
    await act(4_000);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (!text.includes("display-idle-shield")) throw error;
    await dismissDisplayIdle(page);
    await act(15_000);
  }
}

export async function clickThroughIdle(page: Page, locator: Locator) {
  await throughIdle(page, (timeout) => locator.click({ timeout }));
}

export async function hoverThroughIdle(page: Page, locator: Locator) {
  await throughIdle(page, (timeout) => locator.hover({ timeout }));
}

export async function revealCanvasControls(page: Page) {
  if (await page.locator(".controls-dock.collapsible").count()) {
    const opacity = await page
      .locator("footer.controls")
      .evaluate((el) => getComputedStyle(el).opacity);
    if (opacity !== "1")
      await page
        .getByRole("button", { name: "Show canvas controls", exact: true })
        .click();
    await expect(page.locator("footer.controls")).toHaveCSS("opacity", "1");
  }
}
