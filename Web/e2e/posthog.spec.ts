import { gunzipSync } from "node:zlib";
import type { Page, Request } from "@playwright/test";
import { test, expect, POSTHOG_REQUEST } from "./analytics-fixture";
import { CAST_RECEIVER_URL } from "../lib/cast";

// The real SDK batches and compresses events. Retain only event/URL properties,
// never the project token, identities, full requests or pairing credentials.
function pageviews(request: Request) {
  const body = request.postDataBuffer();
  if (!body) return [];
  let payload = body.toString();
  if (body[0] === 0x1f && body[1] === 0x8b) {
    payload = gunzipSync(body).toString();
  } else if (payload.startsWith("data=")) {
    payload = Buffer.from(
      new URLSearchParams(payload).get("data")!,
      "base64",
    ).toString();
  }
  const data = JSON.parse(payload);
  return (Array.isArray(data) ? data : (data.batch ?? [data]))
    .filter((event) => event.event === "$pageview")
    .map((event) => ({
      currentURL: event.properties.$current_url,
      entryURL: event.properties.$session_entry_url,
      fragmentLeaked: JSON.stringify(event).includes(
        "analytics-privacy-fixture",
      ),
    }));
}

async function observe(page: Page) {
  const attempts: string[] = [];
  const views: ReturnType<typeof pageviews> = [];
  page.on("request", (request) => {
    if (!POSTHOG_REQUEST.test(request.url())) return;
    const url = new URL(request.url());
    attempts.push(url.host + url.pathname);
    if (url.hostname === "us.i.posthog.com" && request.method() === "POST") {
      views.push(...pageviews(request));
    }
  });
  // CAF transport is unrelated to analytics. Avoid external SDK/network timing
  // while leaving Nova's actual boot scripts, hydration and SDK intact.
  await page.route(CAST_RECEIVER_URL, (route) =>
    route.fulfill({ contentType: "application/javascript", body: "" }),
  );
  return { attempts, views };
}

for (const path of ["/cast", "/appliance"]) {
  // The e2e server runs on 127.0.0.1:3100, so PostHog must never init or
  // capture here: local dev/QA runs send nothing to the production project.
  // Non-localhost init/capture behaviour is covered by the unit tests.
  test(`sends no PostHog requests from localhost on ${path}`, async ({
    page,
  }) => {
    const { attempts, views } = await observe(page);
    await page.goto(path + "#analytics-privacy-fixture");
    await page.waitForTimeout(5500);
    expect(attempts).toEqual([]);
    expect(views).toEqual([]);
  });

  test(`honors DNT on ${path}`, async ({ page }) => {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "doNotTrack", { get: () => "1" }),
    );
    const { attempts } = await observe(page);
    await page.goto(path);
    await page.waitForTimeout(5500);
    expect(attempts).toEqual([]);
  });
}

test("does not initialize analytics on a non-analytics route", async ({
  page,
}) => {
  const { attempts } = await observe(page);
  await page.goto("/support");
  await expect(
    page.getByRole("heading", { name: "Canvas Cast support" }),
  ).toBeVisible();
  await page.waitForTimeout(5500);
  expect(attempts).toEqual([]);
});
