// Actual bundled renderer + generated artifacts; native persistence is simulated here.
// Run from Canvas with its existing local server (pnpm serve).
import {chromium, webkit} from '@playwright/test';
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import path from 'node:path';
import {performance} from 'node:perf_hooks';

const [input, output, browserName = 'webkit'] = process.argv.slice(2);
if (!input || !output || !['chromium','webkit'].includes(browserName)) throw Error('Usage: node script/personal-software-eval.mjs generation.json output.json [webkit|chromium]');
const generation = JSON.parse(await readFile(input, 'utf8'));
if (generation.version !== 1 || !Array.isArray(generation.results) || generation.results.length > 30) throw Error('Invalid generation report');
const browser = await ({chromium, webkit}[browserName]).launch();
const results = [];
async function save() {
  await writeFile(output,JSON.stringify({version:1,evidenceKind:generation.evidenceKind ?? 'unknown',corpusSHA256:generation.corpusSHA256,partition:generation.partition,
    browser:browserName,plannedCaseIDs:generation.plannedCaseIDs,
    boundary:'Artifacts exercised in the bundled browser renderer. See evidenceKind for authored fixtures versus provider generation. Synthetic state acknowledgements and snapshots; no native durable storage, routing, physical phone/TV, real source auth, or visual correctness is proven. Reopen uses a fresh page with retained fixture state.',
    qualified:false,results},null,2)+'\n');
}
try {
  await save();
  for (const row of generation.results) {
    const result = {caseID:row.caseID, passed:false, visualReview:'pending', nativePersistence:'not-tested', costUSD:row.costUSD,
      generationMS:row.generationMS, revisionMS:row.revisionMS, repairAttempts:row.repairAttempts,
      createPaintMS:null, reopenMS:null, editPaintMS:null, behaviorMS:null};
    let context, stage='artifact-availability';
    try {
      if (!row.artifact || !row.editedArtifact) throw Error('Missing artifact');
      context = await browser.newContext({viewport:{width:402,height:874}, reducedMotion:'reduce'});
      let externalRequests=0, unsupportedActions=0, state={revision:0,value:structuredClone(row.artifact.initialState ?? {})};
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === 'http://127.0.0.1:4178') return route.continue();
        externalRequests++; return route.abort();
      });
      let sceneRevision=0;
      async function open(artifact, data, retained=state) {
        const page=await context.newPage();
        page.setDefaultTimeout(6000);
        await page.exposeBinding('nativeMessage', async (_, message) => {
          if (message.type === 'state.update') {
            const p=message.payload;
            if (p.sceneRevision !== sceneRevision || p.expectedRevision !== state.revision || p.instanceID !== row.caseID) {
              return {requestID:p.requestID,error:'Stale state'};
            }
            state={revision:state.revision+1,value:structuredClone(p.value)};
            return {requestID:p.requestID,...state};
          }
          if (['action.request','action','action.invoke','request'].includes(message.type)) unsupportedActions++;
          return null;
        });
        await page.addInitScript(() => {
          window.__receipts=[];
          window.webkit={messageHandlers:{lens:{postMessage:message=>{
            if (message.type==='render.receipt') window.__receipts.push(message.payload);
            window.nativeMessage(message).then(ack=>{if(ack) window.lensNext.stateAck(ack);});
          }}}};
        });
        await page.goto('http://127.0.0.1:4178/artifact.html');
        await page.waitForFunction(()=>!!window.lensNext);
        const started=performance.now();
        const payload={artifact,instanceID:row.caseID,sceneRevision:++sceneRevision,presentation:'phone',active:true,
          safeArea:{top:60,right:0,bottom:34,left:0},state:retained,data,params:artifact.initialParams};
        await page.evaluate(payload=>window.lensNext.artifact(payload),payload);
        await page.waitForFunction(()=>window.__receipts.length>0,{},{timeout:15000});
        const receipt=await page.evaluate(()=>window.__receipts.at(-1));
        if (receipt.status!=='paint') throw Error('Renderer rejected artifact');
        return {page,paintMS:performance.now()-started,payload};
      }
      async function check(page, steps) {
        for (const step of steps) {
          if (step.click) await page.getByRole('button',{name:step.click,exact:true}).click();
          else if (step.fill) await page.getByLabel(step.fill,{exact:true}).fill(step.value);
          else if (step.text) await page.getByText(step.text,{exact:false}).first().waitFor({state:'visible'});
          else if (step.absent) await page.getByText(step.absent,{exact:false}).first().waitFor({state:'hidden'});
          else throw Error('Unknown evaluation step');
        }
      }
      const data={value:row.task.data};
      stage='create-paint'; let current=await open(row.artifact,data);result.createPaintMS=current.paintMS;
      const behaviorStarted=performance.now();
      stage='interaction'; await check(current.page,row.task.steps);
      // Await acknowledgement-driven UI before capturing retained state.
      await check(current.page,row.task.retained);
      stage='reopen'; await current.page.close();
      current=await open(row.artifact,data);result.reopenMS=current.paintMS;
      await check(current.page,row.task.retained);
      if (row.task.refresh) {
        stage='refresh';data.value=row.task.refresh.value;
        await current.page.evaluate(payload=>window.lensNext.artifact(payload),{...current.payload,data,state,sceneRevision:++sceneRevision});
        await check(current.page,row.task.refresh.checks);
      }
      stage='edit'; await current.page.close();
      current=await open(row.editedArtifact,data);result.editPaintMS=current.paintMS;
      await check(current.page,row.task.editChecks);
      stage='edited-reopen'; await current.page.close();
      current=await open(row.editedArtifact,data);await check(current.page,row.task.editChecks);
      stage='network-and-actions';if(externalRequests || unsupportedActions)throw Error('Undeclared activity');
      result.behaviorMS=performance.now()-behaviorStarted;
      result.passed=true;
      const screenshots=output+'.screenshots';await mkdir(screenshots,{recursive:true});
      if(!/^[a-z][a-z0-9-]{0,63}$/.test(row.caseID)) throw Error('Invalid case identity');
      await current.page.screenshot({path:path.join(screenshots,row.caseID+'.png')});
    } catch {
      result.failedStage=stage;result.passed=false;
    } finally { await context?.close(); }
    results.push(result);
    await save();
    console.log(`Behavior evaluation: ${results.length}/${generation.results.length}, ${result.passed?'passed':result.failedStage}`);
  }
} finally {await browser.close();}
