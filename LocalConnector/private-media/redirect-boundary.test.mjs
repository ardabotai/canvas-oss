import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { MediaSession } from "./session.mjs";
const { chromium } = await import("../../Web/node_modules/@playwright/test/index.mjs");
test("private redirect chains cannot escape the fixture, while POST login redirects keep browser semantics", async () => {
  let foreignHits = 0, context;
  const foreign = createServer((req, res) => { foreignHits++; res.end("forbidden"); });
  await new Promise(r => foreign.listen(0,"127.0.0.1",r));
  const outside = `http://127.0.0.1:${foreign.address().port}/escape`;
  const fixture = createServer((req,res) => {
    const redirect = (location, headers={}) => {res.writeHead(302,{location,...headers});res.end();};
    if(req.url === "/worker.js" || req.url === "/shared.js") {
      res.setHeader("content-type","text/javascript");
      const action = "fetch('/chain').then(()=>send('escaped'),()=>send('blocked'))";
      return res.end(req.url === "/worker.js" ? "const send=x=>postMessage(x);"+action : "onconnect=e=>{const send=x=>e.ports[0].postMessage(x);"+action+"}");
    }
    if(req.url === "/escape") return redirect(outside);
    if(req.url === "/chain") return redirect("/escape");
    if(req.url === "/login" && req.method === "POST") return redirect("/player",{"set-cookie":"fixture=synthetic; HttpOnly; SameSite=Strict"});
    res.setHeader("content-type","text/html");
    if(req.url === "/player") return res.end(`<title>${req.method}:${req.headers.cookie||""}</title>`);
    res.end('<form action="/login" method="post"><button>Login</button></form>');
  });
  await new Promise(r=>fixture.listen(0,"127.0.0.1",r));
  const origin=`http://127.0.0.1:${fixture.address().port}`;
  const session=new MediaSession({scope:["test","fixture","host"],adapter:{controlledFixture:true,presentation:"trusted-fixture-whole-tab-v1",origin,startPath:"/login",playbackPaths:["/player"],media:[]}});
  try {
    await session.launch({async launchPersistentContext(path,options){context=await chromium.launchPersistentContext(path,options);return context;}},process.env.NOVA_HOST_CHROME||"/usr/bin/chromium");
    const page=context.pages().find(p=>p.url()===origin+"/login");
    await page.getByRole("button",{name:"Login"}).click();
    await page.waitForURL(origin+"/player");
    assert.equal(await page.title(),"GET:fixture=synthetic");
    for(const path of ["/escape","/chain"]){
      await assert.rejects(page.goto(origin+path));
      await page.waitForURL("chrome-error://chromewebdata/");
      assert.equal(foreignHits,0);
      await page.goto(origin+"/login");
      const result=await page.evaluate(async path=>{try {await fetch(path);return "escaped";}catch{return "blocked";}},path);
      assert.equal(result,"blocked");
      assert.equal(foreignHits,0);
    }
    for (const shared of [false,true]) {
      await page.goto(origin+"/login");
      const result=await page.evaluate(shared=>new Promise(resolve=>{
        const worker=shared?new SharedWorker('/shared.js'):new Worker('/worker.js');
        const port=shared?worker.port:worker;
        const finish=value=>{clearTimeout(timer);shared?port.close():worker.terminate();resolve(value);};
        const timer=setTimeout(()=>finish('timeout'),3000);
        port.onmessage=e=>finish(e.data);
        worker.onerror=()=>finish('creation-blocked');
        if(shared)port.start();
      }),shared);
      assert.equal(result,"blocked",shared?"shared worker":"dedicated worker");
      assert.equal(foreignHits,0);
    }
    assert.equal(session.mode,"private");
  } finally {
    await session.close();
    await new Promise(r=>fixture.close(r));
    await new Promise(r=>foreign.close(r));
  }
});
