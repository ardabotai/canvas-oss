import {
  test,
  expect,
  type Page,
  type APIRequestContext,
} from "@playwright/test";

const origin = process.env.NOVA_TEST_ORIGIN || "http://127.0.0.1:3100";

async function connect(page: Page, request: APIRequestContext) {
  await page.goto("/");
  await expect(page.locator(".qr")).toBeVisible();
  const code = new URL(
    (await page.locator(".pair-link").getAttribute("href"))!,
  ).hash.slice(1);
  const claim = await (
    await request.post("/control/claim_canvas", { data: { code } })
  ).json();
  expect(claim.ok).toBe(true);
  const token = claim.result.controlToken as string;
  const call = async (name: string, args: any = {}) =>
    (
      await request.post(`${origin}/control/${name}`, {
        headers: { Authorization: "Bearer " + token },
        data: args,
      })
    ).json();
  const mutate = async (name: string, args: any = {}) => {
    await page.bringToFront();
    const state = await call("get_canvas");
    expect(state.ok, JSON.stringify(state)).toBe(true);
    return call(name, {
      operationID: crypto.randomUUID(),
      expectedRevision: state.result.revision,
      ...args,
    });
  };
  return { token, call, mutate };
}

test("authored HTML runs live drawing and data updates without a catalog", async ({page,request})=>{
 const {call,mutate}=await connect(page,request);
 expect((await call("list_templates")).ok).not.toBe(true);
 const source=`<!doctype html><style>body{margin:0;background:#080b11;color:white;font:64px system-ui}main{padding:80px}canvas{width:100%;height:400px}</style><main><h1 id="title">Give your agent a canvas</h1><canvas width="1600" height="400"></canvas><output id="value">Waiting</output></main><script>window.framesDrawn=0;const c=document.querySelector('canvas'),ctx=c.getContext('2d');function draw(t){window.framesDrawn++;ctx.fillStyle='#080b11';ctx.fillRect(0,0,c.width,c.height);ctx.fillStyle='#73e4bf';ctx.fillRect((t/5)%1400,100,120,120);document.body.dataset.frames=window.framesDrawn;requestAnimationFrame(draw)}requestAnimationFrame(draw);window.addEventListener('nova:data',e=>document.querySelector('#value').textContent=String(e.detail.value));</script>`;
 const painted=await mutate('render',{title:'Authored canvas',format:'html',source});
 expect(painted.ok,JSON.stringify(painted)).toBe(true);expect(painted.result.receipt).toBe('paint');
 const frame=page.frameLocator('iframe.component-frame');
 await expect(frame.locator('#title')).toHaveText('Give your agent a canvas');
 await expect.poll(async()=>Number(await frame.locator('body').getAttribute('data-frames'))).toBeGreaterThan(2);
 const before=await call('get_canvas'),id=before.result.focusedID;
 const updated=await mutate('set_component_data',{componentID:id,data:{value:'Automatically updated'}});
 expect(updated.ok,JSON.stringify(updated)).toBe(true);
 await expect(frame.locator('#value')).toHaveText('Automatically updated');
 const after=await call('read_component',{componentID:id});expect(after.result.source).toBe(source);expect(after.result.version).toBe(1);
 const scripted=await mutate('execute_script',{componentID:id,script:"document.querySelector('#title').textContent='Agent controlled';return {frames:window.framesDrawn,audio:typeof AudioContext};"});
 expect(scripted.ok,JSON.stringify(scripted)).toBe(true);
 expect(scripted.result.value.frames).toBeGreaterThan(2);expect(scripted.result.value.audio).toBe('function');
 await expect(frame.locator('#title')).toHaveText('Agent controlled');
});
