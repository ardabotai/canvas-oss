import { test, expect } from "@playwright/test";

test("typed fill and select honor inherited disabled state and first-legend exceptions", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claim = await (
    await request.post("/control/claim_canvas", { data: { code } })
  ).json();
  const call = async (name: string, args = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + claim.result.controlToken },
        data: args,
      })
    ).json();
  const mutate = async (name: string, args = {}) =>
    call(name, {
      operationID: crypto.randomUUID(),
      expectedRevision: (await call("get_canvas")).result.revision,
      ...args,
    });
  const created = await mutate("create_component", {
    title: "Disabled targets",
    format: "html",
    source: `<fieldset id="group">
      <legend><input id="legend" value="original"></legend>
      <input id="disabled" value="original">
      <legend><input id="second-legend" value="original"></legend>
      <fieldset><legend><input id="nested" value="original"></legend></fieldset>
      <select id="disabled-select"><option value="a">A</option><option value="b">B</option></select>
      </fieldset>
      <select id="options"><option value="a">A</option><optgroup disabled label="Disabled"><option value="b">B</option></optgroup><option value="c">C</option></select>
      <select id="duplicate"><option value="a">A</option><optgroup disabled label="Disabled"><option value="b">Disabled B</option></optgroup><option value="b">Enabled B</option></select>
      <script>window.events=[];for(const name of ['input','change'])document.addEventListener(name,e=>events.push(e.target.id+':'+name));</script>`,
  });
  expect(created.ok).toBe(true);
  const componentID = created.result.focusedID;
  const target = { componentID, expectedComponentVersion: 1 };
  const inspected = await mutate("inspect", {
    ...target,
    selector: "#disabled",
  });
  const selected = await mutate("inspect", {
    ...target,
    selector: "#disabled-select",
  });
  expect(inspected.ok).toBe(true);
  expect(selected.ok).toBe(true);
  expect(
    (
      await mutate("execute_script", {
        componentID,
        script: "document.querySelector('#group').disabled=true;return true",
      })
    ).ok,
  ).toBe(true);
  for (const selector of [
    "#disabled",
    "#second-legend",
    "#nested",
    "#disabled-select",
  ])
    expect(
      (await mutate("inspect", { ...target, selector })).error.message,
    ).toContain("target_not_interactive");
  const fill = await mutate("fill", {
    ...target,
    selector: "#disabled",
    targetID: inspected.result.value.targetID,
    value: "changed",
  });
  expect(fill.error.message).toContain("target_not_interactive");
  const select = await mutate("select", {
    ...target,
    selector: "#disabled-select",
    targetID: selected.result.value.targetID,
    value: "b",
  });
  expect(select.error.message).toContain("target_not_interactive");
  for (const selector of ["#options", "#duplicate"]) {
    const observation = await mutate("inspect", { ...target, selector });
    expect(observation.ok).toBe(true);
    const result = await mutate("select", {
      ...target,
      selector,
      targetID: observation.result.value.targetID,
      value: "b",
    });
    expect(result.error.message).toContain("target_not_option");
  }
  const frame = page.frameLocator("iframe.component-frame");
  await expect(frame.locator("#disabled")).toHaveValue("original");
  for (const selector of ["#disabled-select", "#options", "#duplicate"])
    await expect(frame.locator(selector)).toHaveValue("a");
  const events = await mutate("execute_script", {
    componentID,
    script: "return window.events",
  });
  expect(events.result.value).toEqual([]);
  // The first legend is exempt from its own fieldset's disabled state.
  const legend = await mutate("inspect", { ...target, selector: "#legend" });
  expect(legend.ok).toBe(true);
  expect(
    (
      await mutate("fill", {
        ...target,
        selector: "#legend",
        targetID: legend.result.value.targetID,
        value: "allowed",
      })
    ).ok,
  ).toBe(true);
  await expect(frame.locator("#legend")).toHaveValue("allowed");
  const enabled = await mutate("inspect", { ...target, selector: "#options" });
  expect(
    (
      await mutate("select", {
        ...target,
        selector: "#options",
        targetID: enabled.result.value.targetID,
        value: "c",
      })
    ).ok,
  ).toBe(true);
  await expect(frame.locator("#options")).toHaveValue("c");
  await call("disconnect_canvas");
});

test("typed targets reject hidden, replaced, inactive and stale versions; late completion preserves unknown outcome", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claim = await (
    await request.post("/control/claim_canvas", { data: { code } })
  ).json();
  const call = async (name: string, args = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + claim.result.controlToken },
        data: args,
      })
    ).json();
  const mutate = async (name: string, args = {}) =>
    call(name, {
      operationID: crypto.randomUUID(),
      expectedRevision: (await call("get_canvas")).result.revision,
      ...args,
    });
  const created = await mutate("create_component", {
    title: "Targets",
    format: "html",
    source: `<input id="name"><input id="hidden" hidden><div style="opacity:0"><input id="transparent"></div><button id="slow">Slow</button><output>0</output><script>document.querySelector('#slow').onclick=()=>{const end=performance.now()+6500;while(performance.now()<end){} document.querySelector('output').textContent=String(Number(document.querySelector('output').textContent)+1)}</script>`,
  });
  expect(created.ok).toBe(true);
  const componentID = created.result.focusedID;
  const target = { componentID, expectedComponentVersion: 1 };
  for (const selector of ["#hidden", "#transparent", "#missing"])
    expect((await mutate("inspect", { ...target, selector })).ok).toBe(false);
  expect(
    (
      await mutate("inspect", {
        ...target,
        expectedComponentVersion: 2,
        selector: "#name",
      })
    ).error.code,
  ).toBe("conflict");
  const inspected = await mutate("inspect", { ...target, selector: "#name" });
  expect(inspected.ok).toBe(true);
  await mutate("execute_script", {
    componentID,
    script: `const e=document.querySelector('#name');e.replaceWith(e.cloneNode(true));return true`,
  });
  const stale = await mutate("fill", {
    ...target,
    selector: "#name",
    targetID: inspected.result.value.targetID,
    value: "replacement must not receive input",
  });
  expect(stale.error.code).toBe("script_error");
  const second = await mutate("create_component", {
    title: "Other",
    format: "html",
    source: "<h1>Other</h1>",
  });
  expect(second.ok).toBe(true);
  expect(
    (await mutate("inspect", { ...target, selector: "#name" })).error.code,
  ).toBe("inactive_component");
  expect((await mutate("navigate", { componentID })).ok).toBe(true);
  const slow = await mutate("inspect", { ...target, selector: "#slow" });
  expect(slow.ok).toBe(true);
  const args = {
    ...target,
    selector: "#slow",
    targetID: slow.result.value.targetID,
    operationID: crypto.randomUUID(),
    expectedRevision: (await call("get_canvas")).result.revision,
  };
  const pending = await call("click", args);
  expect(pending.ok).toBe(false);
  expect(["script_timeout", "unknown_outcome"]).toContain(pending.error.code);
  await expect(
    page.frameLocator("iframe.component-frame").locator("output"),
  ).toHaveText("1");
  expect(await call("click", args)).toEqual(pending);
  await expect(
    page.frameLocator("iframe.component-frame").locator("output"),
  ).toHaveText("1");
  // A new ID cannot bypass the uncertain-execution latch.
  const blocked = await mutate("inspect", { ...target, selector: "#slow" });
  expect(blocked.ok).toBe(false);
  expect(["busy", "unknown_outcome"]).toContain(blocked.error.code);
  await call("disconnect_canvas");
});
