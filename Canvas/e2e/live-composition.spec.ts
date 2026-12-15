import {test,expect,type Page} from '@playwright/test';
const weatherDef={id:'weather',version:1,title:'Weather',description:'Weather',examples:[],paramsSchema:{},dataAdapters:['weather'],actions:['source.open'],renderer:'weather',liveUpdate:{mode:'poll',intervalSeconds:1,staleAfterSeconds:5}};
const timerDef={...weatherDef,id:'timer',renderer:'timer',actions:['timer.pause','timer.resume','timer.cancel'],liveUpdate:{mode:'poll',intervalSeconds:.25,staleAfterSeconds:2}};
const makeScene=(now:number,temperature=72,revision=1)=>({id:'live',revision,layout:'split',preview:false,focusedInstanceID:'weather-one',instances:[
  {id:'weather-one',definitionID:'weather',definitionVersion:1,title:'New York',params:{location:'New York'},data:{status:'ready',value:{location:'New York',temperature,unit:'F',weatherCode:0,current:{time:'2026-09-18T12:00'},timezone:'America/New_York'},sources:[{id:'meteo',title:'Open-Meteo',url:'https://open-meteo.com',fetchedAt:now}],fetchedAt:now}},
  {id:'timer-one',definitionID:'timer',definitionVersion:1,title:'Tea',params:{seconds:300,endsAt:now+300,label:'Tea'},data:{status:'ready',value:{},sources:[]}},
],composition:{root:'dashboard',elements:{dashboard:{type:'PanelLayout',props:{layout:'split'},children:['panel-weather-one','panel-timer-one']},'panel-weather-one':{type:'Panel',props:{instanceID:'weather-one'}},'panel-timer-one':{type:'Panel',props:{instanceID:'timer-one'}}}}});
async function boot(page:Page,path='/') {await page.addInitScript(()=>{(window as any).__messages=[];(window as any).webkit={messageHandlers:{lens:{postMessage:(m:unknown)=>(window as any).__messages.push(m)}}};});await page.goto(path);await page.waitForFunction(()=>!!window.lensNext);}
async function update(page:Page,scene:any){await page.evaluate(({scene,catalog})=>window.lensNext.update?.({scene,catalog}),{scene,catalog:[weatherDef,timerDef]});}

test('live weather updates inside json-render without replacing controls or interrupting a timer',async({page})=>{
  await boot(page);const now=Date.now()/1000;await update(page,makeScene(now));
  await expect(page.locator('[data-renderer="json-render"]')).toBeVisible();await expect(page.locator('.temperature')).toContainText('72');
  const pause=page.getByRole('button',{name:'Pause',exact:true});await pause.focus();
  await page.evaluate(()=>{(window as any).__retainedPause=document.activeElement;});
  const next=makeScene(now+1,74,2);next.instances[1].params.endsAt=now+300;
  await update(page,next);await expect(page.locator('.temperature')).toContainText('74');
  expect(await page.evaluate(()=>(window as any).__retainedPause===document.activeElement&&document.activeElement?.isConnected)).toBe(true);
  await pause.click();expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'action.request',payload:{instanceID:'timer-one',definitionVersion:1,action:'timer.pause',parameters:{}}});
  await expect(page.getByText('Conditions as of 2026-09-18 12:00 · America/New York')).toBeVisible();
});
test('native-shaped composition renders without falling back or emitting an error receipt',async({page})=>{
  await boot(page);const scene=makeScene(Date.now()/1000),elements=scene.composition.elements as Record<string,any>;
  elements.root=elements.dashboard;delete elements.dashboard;scene.composition.root='root';
  await update(page,scene);await expect(page.locator('[data-renderer="json-render"]')).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.filter((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint').length)).toBe(2);
  expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='error'))).toBe(false);
  await expect(page.locator('.composition-error')).toHaveCount(0);
});
test('retained weather visibly ages while source refresh is unavailable',async({page})=>{
  await page.clock.install({time:new Date('2026-09-18T16:00:00Z')});await boot(page);const now=await page.evaluate(()=>Date.now()/1000);await update(page,makeScene(now));
  await expect(page.locator('.data-freshness')).toHaveAttribute('data-freshness','current');await page.clock.fastForward(6000);
  await expect(page.locator('.data-freshness')).toHaveAttribute('data-freshness','stale');await expect(page.getByText('Cached conditions')).toBeVisible();await expect(page.locator('.temperature')).toContainText('72');
});
test('malicious composition cannot dispatch actions and retains safe authored views',async({page})=>{
  await boot(page);const scene=makeScene(Date.now()/1000);(scene.composition.elements['panel-weather-one'] as any).on={click:{action:'shell',params:{command:'no'}}};
  await update(page,scene);await expect(page.getByText('This layout could not be applied. Your views are still available.')).toBeVisible();await expect(page.getByRole('heading',{name:'New York'})).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='error'))).toBe(true);
  expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='action.request'))).toBe(false);
});
test('generated live data updates preserve local state without compiling a second module',async({page})=>{
  await boot(page,'/artifact.html');const source="import React,{useState} from 'react';export default function Live({data}){const [count,setCount]=useState(0);return <section><h1>Temperature {data.temperature}</h1><button onClick={()=>setCount(count+1)}>Count {count}</button><input aria-label='Notes'/></section>}";
  const artifact={id:'live-artifact',definition:{...weatherDef,id:'generated-live',renderer:'generated',artifactID:'live-artifact',actions:[]},source,initialParams:{},examples:[],sources:[]};
  await page.evaluate(artifact=>window.lensNext.artifact?.({artifact,instanceID:'live-one',sceneRevision:1,data:{temperature:72}}),artifact);
  await expect(page.getByRole('heading',{name:'Temperature 72'})).toBeVisible();await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(true);
  await page.getByRole('button',{name:'Count 0'}).click();await page.getByRole('textbox',{name:'Notes'}).fill('Keep this value');
  // Any second compile uses a blob script; make that fail to prove the existing module is reused.
  await page.evaluate(()=>{const append=document.head.appendChild.bind(document.head);document.head.appendChild=((node:Node)=>{if(node instanceof HTMLScriptElement&&node.src.startsWith('blob:'))throw new Error('Unexpected recompile');return append(node);}) as typeof document.head.appendChild;});
  await page.evaluate(artifact=>window.lensNext.artifact?.({artifact,instanceID:'live-one',sceneRevision:2,data:{temperature:74}}),artifact);
  await expect(page.getByRole('heading',{name:'Temperature 74'})).toBeVisible();await expect(page.getByRole('button',{name:'Count 1'})).toBeVisible();await expect(page.getByRole('textbox',{name:'Notes'})).toHaveValue('Keep this value');
});
