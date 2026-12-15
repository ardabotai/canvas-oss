import { chromium, webkit } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';

const server = spawn(process.execPath, ['serve.mjs'], {cwd:new URL('.',import.meta.url),env:{...process.env,PORT:'4179'},stdio:['ignore','pipe','inherit']});
await new Promise((resolve,reject)=>{server.stdout.once('data',resolve);server.once('error',reject);server.once('exit',code=>reject(new Error(`Server exited: ${code}`)));});
const results={measuredAt:new Date().toISOString(),kind:'synthetic bundled canvas update to double-animation-frame paint; no ASR, provider, network data fetch or native bridge overhead',runs:[]};
try {
  for(const [name,engine] of Object.entries({chromium,webkit})){
    const browser=await engine.launch();
    try {
      const page=await browser.newPage({viewport:{width:1280,height:800}});
      await page.addInitScript(()=>{window.__receipts=[];window.webkit={messageHandlers:{lens:{postMessage:message=>{if(message.type==='render.receipt')window.__receipts.push({...message.payload,paintAt:performance.now()});}}}};});
      await page.goto('http://127.0.0.1:4179/');await page.waitForFunction(()=>!!window.lensNext);
      const samples=[];
      for(let revision=1;revision<=35;revision++){
        const start=await page.evaluate(revision=>{const started=performance.now();window.lensNext.update({scene:{id:'benchmark',revision,layout:'focus',preview:false,focusedInstanceID:'weather',instances:[{id:'weather',definitionID:'weather',definitionVersion:1,title:'Synthetic weather',params:{},data:{status:'ready',value:{location:'Synthetic weather',temperature:60+revision%20,unit:'F',weatherCode:0},sources:[]}}]},catalog:[]});return started;},revision);
        await page.waitForFunction(revision=>window.__receipts.some(receipt=>receipt.sceneRevision===revision),revision);
        const end=await page.evaluate(revision=>window.__receipts.find(receipt=>receipt.sceneRevision===revision).paintAt,revision);
        if(revision>5)samples.push(end-start);
      }
      samples.sort((a,b)=>a-b);
      results.runs.push({engine:name,samples:samples.length,medianMS:Number(samples[Math.floor(samples.length/2)].toFixed(2)),p95MS:Number(samples[Math.ceil(samples.length*.95)-1].toFixed(2)),maxMS:Number(samples.at(-1).toFixed(2))});
    } finally {await browser.close();}
  }
  await mkdir('reports',{recursive:true});await writeFile('reports/scene-benchmark.json',JSON.stringify(results,null,2)+'\n');console.log(JSON.stringify(results,null,2));
} finally { server.kill(); }
