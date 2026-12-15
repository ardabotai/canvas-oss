import { test, expect } from '@playwright/test';
const payload = {
  artifact: {id:'phone-counter',definition:{id:'generated-counter',version:1,title:'Counter',description:'Counter',examples:[],paramsSchema:{type:'object',properties:{},additionalProperties:false},dataAdapters:[],actions:[],renderer:'generated',artifactID:'phone-counter'},initialParams:{},examples:[{}],sources:[],stateSchema:{type:'object',properties:{count:{type:'integer'}},additionalProperties:false},initialState:{count:0},
    source:`import React from 'react';export default function Counter({state,actions}){const[error,setError]=React.useState('');return <section><h1>Count: {state.count}</h1><button onClick={async()=>{try{await actions.setState({count:state.count+1});setError('Saved')}catch(e){setError(e.message)}}}>Add one</button><p role="status">{error}</p></section>}`},
  presentation:"phone" as const,sceneRevision:1,instanceID:'counter-instance',state:{revision:0,value:{count:0}},
};
test.beforeEach(async ({page})=>{
  await page.setViewportSize({width:393,height:650});
  await page.addInitScript(()=>{(window as any).__messages=[];(window as any).webkit={messageHandlers:{lens:{postMessage:(message:unknown)=>(window as any).__messages.push(message)}}};});
  await page.goto('/artifact.html');await page.waitForFunction(()=>!!window.lensNext);
  await page.evaluate(payload=>window.lensNext.artifact?.(payload),payload);
  await expect(page.getByRole('heading',{name:'Count: 0'})).toBeVisible();
});
test('durable edits require native acknowledgement and restore after reload',async({page})=>{
  await page.getByRole('button',{name:'Add one'}).click();
  const message=await page.evaluate(()=>(window as any).__messages.find((m:any)=>m.type==='state.update'));
  expect(message.payload).toMatchObject({instanceID:'counter-instance',artifactID:'phone-counter',definitionVersion:1,sceneRevision:1,expectedRevision:0,value:{count:1}});
  await expect(page.getByRole('heading',{name:'Count: 0'})).toBeVisible();
  await page.evaluate(requestID=>window.lensNext.stateAck?.({requestID,revision:1,value:{count:1}}),message.payload.requestID);
  await expect(page.getByRole('heading',{name:'Count: 1'})).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Saved');
  await page.reload();await page.waitForFunction(()=>!!window.lensNext);
  await page.evaluate(payload=>window.lensNext.artifact?.(payload),{...payload,state:{revision:1,value:{count:1}}});
  await expect(page.getByRole('heading',{name:'Count: 1'})).toBeVisible();
});
test('rejected state reports failure and retains the acknowledged value',async({page})=>{
  await page.getByRole('button',{name:'Add one'}).click();
  const message=await page.evaluate(()=>(window as any).__messages.find((m:any)=>m.type==='state.update'));
  await page.evaluate(requestID=>window.lensNext.stateAck?.({requestID,error:'State revision changed'}),message.payload.requestID);
  await expect(page.getByRole('status')).toHaveText('State revision changed');
  await expect(page.getByRole('heading',{name:'Count: 0'})).toBeVisible();
});
test('off-screen content unmounts and resumes from native state',async({page})=>{
  await page.evaluate(()=>window.lensNext.visibility?.(false));
  await expect(page.getByRole('heading')).toHaveCount(0);
  await page.evaluate(payload=>window.lensNext.artifact?.(payload),{...payload,sceneRevision:2,state:{revision:3,value:{count:7}}});
  await expect(page.getByRole('heading',{name:'Count: 7'})).toBeVisible();
});

test('phone artifacts fill their page and reject nested scrolling before paint',async({page})=>{
  expect(await page.locator('#root').boundingBox()).toEqual({x:0,y:0,width:393,height:650});
  expect(await page.locator('#root>section').boundingBox()).toEqual({x:0,y:0,width:393,height:650});
  await page.evaluate(payload=>window.lensNext.artifact?.(payload),{...payload,sceneRevision:2,artifact:{...payload.artifact,id:'oversized',source:`export default function Oversized(){return <main><div style={{height:100,overflow:'auto'}}><p style={{height:1000}}>Too tall</p></div></main>}`}});
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.sceneRevision===2&&m.payload.status==='error'&&m.payload.message.includes('does not fit')))).toBe(true);
  expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.sceneRevision===2&&m.payload.status==='paint'))).toBe(false);
});

test('saved card-sized artifacts expand edge to edge with physical safe areas in both orientations',async({page})=>{
 const artifact={...payload.artifact,id:'saved-card',source:`export default function SavedCard(){return <main style={{width:240,height:260,maxWidth:280,maxHeight:300,margin:'40px auto',borderRadius:32,display:'flex',alignItems:'center',justifyContent:'center',background:'#123445'}}><h1>Existing component</h1></main>}`};
 for(const [revision,viewport,safeArea] of [
  [2,{width:402,height:874},{top:62,right:0,bottom:34,left:0}],
  [3,{width:874,height:402},{top:0,right:62,bottom:21,left:62}],
 ] as const){
  await page.setViewportSize(viewport);
  await page.evaluate(value=>window.lensNext.artifact?.(value),{...payload,artifact,sceneRevision:revision,safeArea});
  await expect(page.getByRole('heading',{name:'Existing component'})).toBeVisible();
  await expect.poll(()=>page.evaluate(revision=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.sceneRevision===revision&&m.payload.status==='paint'),revision)).toBe(true);
  expect(await page.locator('#root>main').boundingBox()).toEqual({x:0,y:0,...viewport});
  const style=await page.locator('#root>main').evaluate(el=>{const s=getComputedStyle(el);return {radius:s.borderRadius,top:s.paddingTop,left:s.paddingLeft}});
  expect(style).toEqual({radius:'0px',top:`${Math.max(16,safeArea.top)}px`,left:`${Math.max(16,safeArea.left)}px`});
 }
});
