import { test, expect } from "@playwright/test";

const fields = `<label>Name<input id="name"></label><label>Category<select id="category"><option value="home">Home</option><option value="work">Work</option></select></label><label><input id="enabled" type="checkbox">Enabled</label><button id="save">Save</button><output></output>`;
const sources = {
  html: `<h1>Form controls</h1>${fields}<script>
  const draw=()=>document.querySelector('output').textContent=JSON.stringify(nova.getState());
  draw();window.addEventListener('nova:state',draw);
  document.querySelector('#save').onclick=async()=>{
    await nova.setState({name:document.querySelector('#name').value,category:document.querySelector('#category').value,enabled:document.querySelector('#enabled').checked});draw();
  };
  </script>`,
  react: `import {useState} from 'react';
  export default function Form({state,actions}) {
    const [name,setName]=useState(''),[category,setCategory]=useState('home'),[enabled,setEnabled]=useState(false);
    return <main><h1>Form controls</h1>
      <label>Name<input id="name" value={name} onChange={e=>setName(e.target.value)}/></label>
      <label>Category<select id="category" value={category} onChange={e=>setCategory(e.target.value)}><option value="home">Home</option><option value="work">Work</option></select></label>
      <label><input id="enabled" type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/>Enabled</label>
      <button id="save" onClick={()=>actions.setState({name,category,enabled})}>Save</button>
      <output>{JSON.stringify(state)}</output>
    </main>
  }`,
};

for (const format of ["html", "react"] as const) {
  test(`${format}: agent browser fills private forms, live scripts update saved state`, async ({
    page,
    browser,
    request,
  }, testInfo) => {
    await page.goto("/");
    await expect(page.locator(".qr")).toBeVisible();
    const code = new URL(
      (await page.locator(".pair-link").getAttribute("href"))!,
    ).hash.slice(1);
    const claim = await (
      await request.post("/control/claim_canvas", { data: { code } })
    ).json();
    expect(claim.ok).toBe(true);
    const call = async (name: string, data: any = {}) =>
      (
        await request.post("/control/" + name, {
          headers: { Authorization: "Bearer " + claim.result.controlToken },
          data,
        })
      ).json();
    const mutate = async (name: string, args: any = {}) => {
      await page.bringToFront();
      const state = (await call("get_canvas")).result;
      const response = await call(name, {
        operationID: crypto.randomUUID(),
        expectedRevision: state.revision,
        ...args,
      });
      expect(response.ok, JSON.stringify(response)).toBe(true);
      return response.result;
    };
    const display = (await call("get_canvas")).result.display;
    const agent = await browser.newContext({
      viewport: {
        width: display.container.width,
        height: display.container.height + 72,
      },
      deviceScaleFactor: display.devicePixelRatio,
    });
    try {
      const draft = await mutate("prepare_draft", {
        action: "create",
        title: "Form controls",
        format,
        source: sources[format],
      });
      const preview = await agent.newPage();
      const errors: string[] = [];
      preview.on("pageerror", (e) => errors.push(e.message));
      preview.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      await preview.goto(draft.previewURL);
      const form = preview.frameLocator(".component-frame");
      await form.getByLabel("Name", { exact: true }).fill("Preview only");
      await form.getByLabel("Category").selectOption("work");
      await form.getByLabel("Enabled").check();
      await form.getByRole("button", { name: "Save", exact: true }).click();
      await expect(form.locator("output")).toHaveText(
        JSON.stringify({
          name: "Preview only",
          category: "work",
          enabled: true,
        }),
      );
      expect(
        (await call("read_draft", { draftID: draft.draftID })).result.component
          .state,
      ).toEqual({});
      await preview.screenshot({
        path: testInfo.outputPath("private-form-review.png"),
      });
      expect(errors).toEqual([]);
      const published = await mutate("publish_draft", {
        draftID: draft.draftID,
        version: draft.version,
        review: "visual",
      });
      const componentID = published.focusedID;
      await expect(
        page.frameLocator(".component-frame").locator("output"),
      ).toHaveText("{}");
      // Typed actions use exactly the same executor and deadline as scripts.
      const typed = async (name: string, selector: string, extra = {}) =>
        mutate(name, {
          componentID,
          expectedComponentVersion: 1,
          selector,
          ...extra,
        });
      const inspected = await typed("inspect", "#name");
      const filled = await typed("fill", "#name", {
        targetID: inspected.value.targetID,
        value: "Typed controlled input",
      });
      expect(filled.value.value).toBe("Typed controlled input");
      expect(filled.value.valueMatches).toBe(true);
      const selected = await typed("inspect", "#category");
      expect(
        (
          await typed("select", "#category", {
            targetID: selected.value.targetID,
            value: "work",
          })
        ).value.value,
      ).toBe("work");
      const save = await typed("inspect", "#save");
      const clickArgs = {
        componentID,
        expectedComponentVersion: 1,
        selector: "#save",
        targetID: save.value.targetID,
        operationID: crypto.randomUUID(),
        expectedRevision: (await call("get_canvas")).result.revision,
      };
      const clicked = await call("click", clickArgs);
      expect(clicked.ok, JSON.stringify(clicked)).toBe(true);
      expect(await call("click", clickArgs)).toEqual(clicked);
      await expect(
        page.frameLocator(".component-frame").locator("output"),
      ).toHaveText(
        JSON.stringify({
          name: "Typed controlled input",
          category: "work",
          enabled: false,
        }),
      );
      const stale = await call("fill", {
        componentID,
        expectedComponentVersion: 1,
        selector: "#name",
        targetID: inspected.value.targetID,
        value: "stale",
        operationID: crypto.randomUUID(),
        expectedRevision: (await call("get_canvas")).result.revision,
      });
      expect(stale.ok).toBe(false);
      const execution = await mutate("execute_script", {
        componentID,
        script: `
        const input=document.querySelector('#name');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Live saved');
        input.dispatchEvent(new Event('input',{bubbles:true}));
        input.dispatchEvent(new Event('change',{bubbles:true}));
        const select=document.querySelector('#category');
        select.value='work';select.dispatchEvent(new Event('change',{bubbles:true}));
        document.querySelector('#enabled').click();
        await new Promise(resolve=>setTimeout(resolve,0));
        document.querySelector('#save').click();
        const deadline=performance.now()+2000;
        while(nova.getState().name!=='Live saved'){
          if(performance.now()>deadline)throw Error('Save was not acknowledged');
          await new Promise(resolve=>setTimeout(resolve,20));
        }
        return nova.getState();
      `,
      });
      const saved = { name: "Live saved", category: "work", enabled: true };
      expect(execution.value).toEqual(saved);
      expect(
        (await call("read_component", { componentID })).result.state,
      ).toEqual(saved);
      await expect(
        page.frameLocator(".component-frame").locator("output"),
      ).toHaveText(JSON.stringify(saved));
    } finally {
      await agent.close();
      await call("disconnect_canvas");
    }
  });
}
