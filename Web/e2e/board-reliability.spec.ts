import { test, expect } from "./analytics-fixture";

test("slot publish paints only its region; offline reload restores the saved board and reconnects", async ({
  page,
  request,
  context,
  browserName,
}) => {
  test.skip(
    browserName === "webkit",
    "WebKit setOffline rejects service-worker navigation; real outage coverage is in pwa.spec.ts.",
  );
  await page.goto("/appliance");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const token = (
    await (
      await request.post("/control/claim_canvas", { data: { code } })
    ).json()
  ).result.controlToken;
  const call = async (name: string, args: any = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + token },
        data: args,
      })
    ).json();
  const mutate = async (name: string, args: any = {}) => {
    const state = await call("get_canvas");
    const result = await call(name, {
      operationID: crypto.randomUUID(),
      expectedRevision: state.result.revision,
      ...args,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return result.result;
  };
  await mutate("create_component", {
    title: "Daily board",
    format: "html",
    source:
      '<h1>Daily board</h1><input aria-label="Keep my input"><div data-nova-slot="chart" style="position:absolute;left:10%;top:25%;width:80%;height:60%"><h2>Original chart</h2></div>',
  });
  const state = (await call("get_canvas")).result;
  const id = state.components[0].id;
  const parent = page.frameLocator(".canvas > .component-surface > iframe");
  await parent.getByRole("textbox").fill("preserved");
  const draft = await mutate("prepare_draft", {
    action: "update",
    componentID: id,
    slot: "chart",
    title: "Rain chart",
    format: "html",
    source:
      '<h2>Rain in millimetres</h2><p id="amount"></p><script>function draw(){document.querySelector("#amount").textContent=nova.getData().amount+" mm"}draw();addEventListener("nova:data",draw)</script>',
    data: { amount: 7 },
  });
  await expect(
    parent.getByRole("heading", { name: "Original chart" }),
  ).toBeVisible();
  await mutate("publish_draft", {
    draftID: draft.draftID,
    version: draft.version,
    review: "structural",
  });
  const slot = page.frameLocator('[data-slot="chart"] iframe');
  await expect(
    slot.getByRole("heading", { name: "Rain in millimetres" }),
  ).toBeVisible();
  await expect(parent.getByRole("textbox")).toHaveValue("preserved");
  await mutate("set_component_data", {
    componentID: id,
    slot: "chart",
    data: { amount: 12 },
  });
  await expect(slot.locator("#amount")).toHaveText("12 mm");
  await expect(parent.getByRole("textbox")).toHaveValue("preserved");
  const after = (await call("get_canvas")).result;
  expect(after.components[0].version).toBe(state.components[0].version);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator("#saved")).toContainText("Last saved");
  await expect(page.locator("#saved")).toContainText("Content may be stale");
  await expect(
    page.frameLocator('[data-slot="chart"] iframe').locator("#amount"),
  ).toHaveText("12 mm");
  const credentialsCached = await page.evaluate(async () =>
    (
      await Promise.all(
        (await caches.keys()).map(async (key) =>
          (await (await caches.open(key)).keys()).map(
            (r) => new URL(r.url).pathname,
          ),
        ),
      )
    )
      .flat()
      .some((p) => p.startsWith("/control") || p === "/appliance"),
  );
  expect(credentialsCached).toBe(false);
  await context.setOffline(false);
  await page.getByRole("link", { name: "Try again" }).click();
  await expect(page.locator(".qr")).toHaveCount(0);
  await expect(
    page.frameLocator('[data-slot="chart"] iframe').locator("#amount"),
  ).toHaveText("12 mm");
  await expect.poll(async () => (await call("get_canvas")).ok).toBe(true);
});
