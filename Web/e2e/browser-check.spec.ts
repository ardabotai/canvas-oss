import { test, expect } from "@playwright/test";

// These provider fixtures rely on Playwright request routing. WebKit requests
// controlled by a service worker bypass those mocks; real workers are covered
// by pwa.spec.ts and the remaining end-to-end journeys.
test.use({ serviceWorkers: "block" });

// Provider simulation only. Server tests cover real HTTP gating and Siteverify
// failures; the hosted check must additionally qualify a real Turnstile token.
test("browser obtains proof before creating a canvas", async ({ page }) => {
  await page.route("**/control/browser-config", (route) =>
    route.fulfill({ json: { siteKey: "fixture" } }),
  );
  await page.route(
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
    (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: `window.turnstile = { render(el, options) { setTimeout(() => options.callback('fixture-proof'), 0); return 'fixture'; }, remove() {} };`,
      }),
  );
  let proof: string | undefined;
  page.on("request", (request) => {
    if (request.url().endsWith("/control/owner") && request.method() === "POST")
      proof = request.headers()["x-nova-browser-token"];
  });
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  expect(proof).toBe("fixture-proof");
  await expect(
    page.getByLabel("Browser verification", { exact: true }),
  ).toHaveCount(0);
});

test("disconnect cancels browser verification without creating a canvas", async ({
  page,
}) => {
  await page.route("**/control/browser-config", (route) =>
    route.fulfill({ json: { siteKey: "fixture" } }),
  );
  await page.route(
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
    (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: `window.__turnstile = { rendered: 0, removed: 0 }; window.turnstile = { render(el) { window.__turnstile.rendered++; el.textContent = 'Waiting for verification'; return 'fixture'; }, remove() { window.__turnstile.removed++; } };`,
      }),
  );
  let creations = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/control/owner") && request.method() === "POST")
      creations++;
  });
  await page.goto("/");
  await expect(page.getByText("Waiting for verification")).toBeVisible();
  await page
    .getByRole("button", { name: "Canvas controls", exact: true })
    .click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  // Disconnect restarts pairing: the pending check is torn down and replaced
  // by a fresh one, and no owner is ever created from the abandoned attempt.
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __turnstile: object }).__turnstile,
      ),
    )
    .toEqual({ rendered: 2, removed: 1 });
  await expect(page.locator(".status")).toHaveText("connecting");
  await expect(
    page.getByLabel("Browser verification", { exact: true }),
  ).toHaveCount(1);
  expect(creations).toBe(0);
});
