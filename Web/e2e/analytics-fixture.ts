import { test as base, expect } from "@playwright/test";

export const POSTHOG_REQUEST =
  /^https:\/\/(?:us\.i|us-assets\.i)\.posthog\.com\//;

// Display analytics intentionally include headless browsers. Never send test
// events (or fetch project configuration) to the shared production project.
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.route(POSTHOG_REQUEST, (route) => route.abort());
    await use(context);
  },
});
export { expect };
