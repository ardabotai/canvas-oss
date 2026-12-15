import { expect, it } from "vitest";
import config from "../next.config.mjs";

it("preserves main's CSP without restricting live component connections", async () => {
  const headers = await config.headers!();
  const policy = headers
    .find((entry) => entry.source === "/:path*")!
    .headers.find((header) => header.key === "Content-Security-Policy")!.value;
  expect(policy).toBe(
    "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
  );
  // srcdoc frames inherit the parent CSP. A connect-src here blocks components'
  // external HTTPS fetch, EventSource and WSS feeds, even with their own policy.
  expect(policy).not.toMatch(/(?:^|;)\s*connect-src(?:\s|;|$)/);
});
