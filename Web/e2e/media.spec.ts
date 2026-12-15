import { test, expect } from "@playwright/test";

const playerURL = "https://www.youtube.com/embed/M7lc1UVf-VE?playsinline=1";
const vimeoURL = "https://player.vimeo.com/video/123456?muted=1";
// Deliberately a provider fixture, not a claim of real YouTube playback.
// It needs normal-origin storage, as the real YouTube bootstrap does.
const provider = `<h1>Provider player fixture</h1><button id="play">Play</button><output></output><script>
let denied=false;try{void parent.document.body}catch{denied=true}
localStorage.setItem('player-test','ready');
document.querySelector('output').textContent=JSON.stringify({parentDenied:denied,storage:localStorage.getItem('player-test'),referrer:document.referrer});
document.querySelector('button').onclick=()=>{document.querySelector('button').textContent='Player control clicked'};
parent.postMessage({nova:true,message:{type:'state.update',payload:{value:{injected:true}}}},'*');
</script>`;

test("HTML and React hosted players preserve provider origin, public referrer and canvas isolation", async ({
  page,
  request,
}) => {
  const referrers: string[] = [];
  await page.route("https://www.youtube.com/embed/**", async (route) => {
    referrers.push((await route.request().allHeaders()).referer || "");
    await route.fulfill({ contentType: "text/html", body: provider });
  });
  await page.route("https://player.vimeo.com/video/**", (route) =>
    route.fulfill({ contentType: "text/html", body: provider }),
  );
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const token = (
    await (
      await request.post("/control/claim_canvas", { data: { code } })
    ).json()
  ).result.controlToken;
  const call = async (name: string, data: any = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + token },
        data,
      })
    ).json();
  const mutate = async (name: string, data: any = {}) => {
    const state = (await call("get_canvas")).result;
    const response = await call(name, {
      operationID: crypto.randomUUID(),
      expectedRevision: state.revision,
      ...data,
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    return response.result;
  };
  for (const format of ["html", "react"]) {
    const source =
      format === "html"
        ? `<nova-video title="Live stream" style="display:block;width:320px;height:220px" src="${playerURL}"></nova-video>`
        : `export default function Video(){return <div><iframe title="Live stream" style={{width:320,height:220,border:0}} src="${playerURL}"/></div>}`;
    const created = await mutate("create_component", {
      title: "Video",
      format,
      source,
    });
    const hosted = page.locator(".media-player");
    await expect(hosted).toHaveCount(1);
    const content = page.frameLocator(".media-player");
    await expect(content.getByRole("heading")).toHaveText(
      "Provider player fixture",
    );
    const result = JSON.parse(await content.locator("output").innerText());
    expect(result.parentDenied).toBe(true);
    expect(result.storage).toBe("ready");
    expect(result.referrer).toBe(new URL(page.url()).origin + "/");
    await content.getByRole("button", { name: "Play", exact: true }).click();
    await expect(content.getByRole("button")).toHaveText(
      "Player control clicked",
    );
    const dimensions = await hosted.boundingBox();
    expect(dimensions?.width).toBe(320);
    expect(dimensions?.height).toBe(220);
    const state = await call("read_component", {
      componentID: created.focusedID,
    });
    expect(state.result.state).toEqual({});
    const isolated = await mutate("execute_script", {
      componentID: created.focusedID,
      script:
        "let parentDenied=false,storageDenied=false;try{void parent.document.body}catch{parentDenied=true}try{void localStorage.length}catch{storageDenied=true}return {parentDenied,storageDenied}",
    });
    expect(isolated.value).toEqual({ parentDenied: true, storageDenied: true });
    await mutate("execute_script", {
      componentID: created.focusedID,
      script: `document.querySelector('nova-video,iframe').setAttribute('src',${JSON.stringify(vimeoURL)});return true`,
    });
    await expect(hosted).toHaveAttribute("src", vimeoURL);
    await expect(content.getByRole("heading")).toBeVisible();
    await mutate("execute_script", {
      componentID: created.focusedID,
      script:
        "document.querySelector('nova-video,iframe').style.display='none';return true",
    });
    await expect(hosted).toHaveCount(0);
  }
  expect(referrers.length).toBeGreaterThanOrEqual(2);
  expect(
    referrers.every((value) => value === new URL(page.url()).origin + "/"),
  ).toBe(true);
  await call("disconnect_canvas");
});

test("unapproved frames stay blocked and hostile player layout cannot escape into controls", async ({
  page,
  request,
}) => {
  let badRequests = 0;
  await page.route("https://evil.example/**", (route) => {
    badRequests++;
    return route.abort();
  });
  await page.route("https://www.youtube.com/embed/**", (route) =>
    route.fulfill({ contentType: "text/html", body: provider }),
  );
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const token = (
    await (
      await request.post("/control/claim_canvas", { data: { code } })
    ).json()
  ).result.controlToken;
  const call = async (name: string, data: any = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + token },
        data,
      })
    ).json();
  const created = await call("create_component", {
    operationID: crypto.randomUUID(),
    expectedRevision: 0,
    title: "Blocked",
    format: "html",
    source:
      '<h1>Sandbox remains isolated</h1><nova-video src="https://evil.example/player"></nova-video><iframe src="https://evil.example/iframe"></iframe>',
  });
  expect(created.ok).toBe(true);
  await expect(
    page.frameLocator(".component-frame").getByRole("heading"),
  ).toBeVisible();
  await expect(page.locator(".media-player")).toHaveCount(0);
  expect(badRequests).toBe(0);
  // A generated component can forge its own bridge messages. The host must
  // still enforce origin/path and clipping, rather than trusting the bootstrap.
  const id = created.result.focusedID;
  const forged = await call("execute_script", {
    operationID: crypto.randomUUID(),
    expectedRevision: created.result.revision,
    componentID: id,
    script: `parent.postMessage({nova:true,message:{type:'media.layout',payload:{instanceID:${JSON.stringify(id)},artifactID:${JSON.stringify(id)},definitionVersion:1,players:[{id:'forged',src:'https://evil.example/player',title:'Bad',x:0,y:0,width:9000,height:9000,clip:{x:0,y:0,width:9000,height:9000}}]}}},'*');return true`,
  });
  expect(forged.ok).toBe(true);
  await expect(page.locator(".media-player")).toHaveCount(0);
  expect(badRequests).toBe(0);
  await call("disconnect_canvas");
});

test("private preview renders hosted media while the live screen stays unpublished", async ({
  page,
  request,
  browser,
}) => {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const token = (
    await (
      await request.post("/control/claim_canvas", { data: { code } })
    ).json()
  ).result.controlToken;
  const call = async (name: string, data: any = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + token },
        data,
      })
    ).json();
  const draft = await call("prepare_draft", {
    operationID: crypto.randomUUID(),
    expectedRevision: 0,
    action: "create",
    title: "Media draft",
    format: "html",
    source: `<nova-video title="Preview video" src="${playerURL}" style="width:320px;height:220px"></nova-video>`,
  });
  expect(draft.ok, JSON.stringify(draft)).toBe(true);
  const agent = await browser.newContext();
  await agent.route("https://www.youtube.com/embed/**", (route) =>
    route.fulfill({ contentType: "text/html", body: provider }),
  );
  const preview = await agent.newPage();
  try {
    await preview.goto(draft.result.previewURL);
    await expect(
      preview.frameLocator(".media-player").getByRole("heading"),
    ).toHaveText("Provider player fixture");
    const publicReferrer = JSON.parse(
      await preview.frameLocator(".media-player").locator("output").innerText(),
    ).referrer;
    expect(publicReferrer).toBe(new URL(page.url()).origin + "/");
    expect(publicReferrer).not.toContain("preview");
    await expect(page.locator(".media-player")).toHaveCount(0);
    expect((await call("get_canvas")).result.components).toHaveLength(0);
  } finally {
    await agent.close();
    await call("disconnect_canvas");
  }
});

test("unsupported service-only updates preserve the canvas without tabs or placeholders", async ({
  page,
  request,
  context,
}) => {
  let externalRequests = 0;
  await context.route("https://www.netflix.com/**", (route) => {
    externalRequests++;
    return route.abort();
  });
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claim = await (
    await request.post("/control/claim_canvas", { data: { code } })
  ).json();
  const call = async (name: string, data: any = {}) =>
    (
      await request.post("/control/" + name, {
        headers: { Authorization: "Bearer " + claim.result.controlToken },
        data,
      })
    ).json();
  try {
    expect((await call("get_canvas")).result.media.externalPlayback).toBe(
      false,
    );
    const created = await call("create_component", {
      operationID: crypto.randomUUID(),
      expectedRevision: 0,
      title: "Existing",
      format: "html",
      source: "<h1>Keep this canvas</h1>",
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    for (const format of ["html", "react"]) {
      const source =
        format === "html"
          ? '<nova-video src="https://www.netflix.com/" style="width:100%;height:100%"></nova-video>'
          : 'export default function Video(){return <nova-video src="https://www.netflix.com/" style={{width:"100%",height:"100%"}}/>}';
      const update = await call("update_component", {
        operationID: crypto.randomUUID(),
        expectedRevision: created.result.revision,
        componentID: created.result.focusedID,
        title: "Unsupported",
        format,
        source,
      });
      expect(update.ok, JSON.stringify(update)).toBe(false);
      await expect(
        page.frameLocator(".component-frame").getByRole("heading"),
      ).toHaveText("Keep this canvas");
      await expect(
        page.locator(".media-player,.media-unavailable"),
      ).toHaveCount(0);
      expect((await call("get_canvas")).result.revision).toBe(
        created.result.revision,
      );
      expect(context.pages()).toHaveLength(1);
      expect(externalRequests).toBe(0);
    }
  } finally {
    await call("disconnect_canvas");
  }
});
