import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import {
  componentActionScript,
  componentActions,
  isComponentAction,
  type ComponentActionArgs,
} from "../control/component-actions.ts";

describe("componentActionScript", () => {
  it("only builds scripts for the fixed actions", () => {
    expect(componentActions).toEqual(["inspect", "click", "fill", "select"]);
    expect(isComponentAction("click")).toBe(true);
    expect(isComponentAction("execute_script")).toBe(false);
    expect(() =>
      componentActionScript("execute_script", { selector: "body" }),
    ).toThrow("Unknown component action.");
  });

  it("produces plain JavaScript with arguments as JSON literals", () => {
    const hostile = '"),alert(1),("';
    const script = componentActionScript("fill", {
      selector: hostile,
      targetID: "t",
      value: "</script>",
    });
    // Parses as an async function body: no TypeScript survives serialisation.
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    expect(() => new AsyncFunction(script)).not.toThrow();
    expect(script).toContain(JSON.stringify(hostile));
    expect(script).not.toMatch(/\bas (const|unknown)\b|: ComponentAction/);
  });
});

describe("executor in a real browser", () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, 60000);
  afterAll(() => browser?.close());
  beforeEach(async () => {
    page = await browser.newPage();
    // localhost is a secure context, as production frames are; about:blank
    // is not, and lacks crypto.randomUUID.
    await page.route("http://localhost/", (route) =>
      route.fulfill({ contentType: "text/html", body: fixture }),
    );
    await page.goto("http://localhost/");
  });
  const fixture = `
      <input id="name" value="old">
      <input id="secret" type="password">
      <button id="go" onclick="this.dataset.clicked='yes'">Go</button>
      <div id="plain">text</div>
      <select id="pick"><option value="a">A</option><option value="b" disabled>B</option><option value="c">C</option></select>
      <p class="dup"></p><p class="dup"></p>`;

  const run = (action: string, args: ComponentActionArgs) =>
    page.evaluate(
      (script) =>
        new (Object.getPrototypeOf(async () => {}).constructor)(script)(),
      componentActionScript(action, args),
    );

  it("inspects, then fills through the observed target", async () => {
    const seen = await run("inspect", { selector: "#name" });
    expect(seen).toMatchObject({ tag: "input", value: "old" });
    const filled = await run("fill", {
      selector: "#name",
      targetID: seen.targetID,
      value: "new",
    });
    expect(filled).toMatchObject({ value: "new", valueMatches: true });
    expect(await page.inputValue("#name")).toBe("new");
  });

  it("rejects a target whose state changed after inspection", async () => {
    const seen = await run("inspect", { selector: "#name" });
    await page.fill("#name", "changed elsewhere");
    await expect(
      run("fill", { selector: "#name", targetID: seen.targetID, value: "x" }),
    ).rejects.toThrow("stale_component_target");
  });

  it("targets are single use", async () => {
    const seen = await run("inspect", { selector: "#go" });
    await run("click", { selector: "#go", targetID: seen.targetID });
    expect(await page.getAttribute("#go", "data-clicked")).toBe("yes");
    await expect(
      run("click", { selector: "#go", targetID: seen.targetID }),
    ).rejects.toThrow("stale_component_target");
  });

  it.each([
    ["inspect", ".dup", "selector_must_match_one_element"],
    ["inspect", "#secret", "target_private"],
  ])("%s %s fails with %s", async (action, selector, error) => {
    await expect(run(action, { selector })).rejects.toThrow(error);
  });

  it("refuses actions the element does not support", async () => {
    const plain = await run("inspect", { selector: "#plain" });
    await expect(
      run("click", { selector: "#plain", targetID: plain.targetID }),
    ).rejects.toThrow("target_not_button");
    const pick = await run("inspect", { selector: "#pick" });
    await expect(
      run("select", { selector: "#pick", targetID: pick.targetID, value: "b" }),
    ).rejects.toThrow("target_not_option");
  });
});
