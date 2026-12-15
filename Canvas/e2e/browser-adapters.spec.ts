import {test,expect,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';

// Production isolated-world scripts, exercised only on offline controlled fixtures.
// These tests do not establish live provider or physical microphone compatibility.
const swift=readFileSync(new URL('../../Sources/LensNextApp/BrowserDOMScripts.swift',import.meta.url),'utf8');
const scripts=Object.fromEntries([...swift.matchAll(/static let (\w+) = #"""([\s\S]*?)"""#/g)].map(match=>[match[1],match[2]]));
async function fixture(page:Page,body:string,url='https://fieldguide.example/articles') {
  await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><title>Field guide</title><style>body{font:16px sans-serif}a,input,button,summary{margin:8px;display:inline-block;min-height:24px}</style>${body}`}));
  await page.goto(url);
}
async function run(page:Page,body:string,args:Record<string,unknown>={}) {
  return page.evaluate(async({source,args})=>{
    const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor;
    return new AsyncFunction(...Object.keys(args),source)(...Object.values(args));
  },{source:scripts.runtime+'\n'+scripts[body],args});
}
const snapshot=(page:Page)=>run(page,'snapshotBody');
function action(state:any,target:any,operation='click',text?:string) {
  return {snapshotID:state.snapshotID,snapshotRevision:state.revision,documentID:state.documentID,targetID:target?.targetID??null,targetFingerprint:target?.fingerprint??null,operation,text:text??null};
}

test('snapshot retains stable real node references and exports only eligible public controls',async({page})=>{
  await fixture(page,`<a href="/oak">Oak trees</a><form role="search" action="/find" method="get"><label>Search<input name="q" type="search" value="private existing query"></label></form><details><summary>Leaf shapes</summary><p>Details</p></details><button>Purchase</button>`);
  const first=await snapshot(page),second=await snapshot(page);
  expect(first.elements.map((e:any)=>[e.label,e.kind,e.allowedOperations])).toEqual([
    ['Oak trees','navigate',['click']],['Search','search',['search']],['Leaf shapes','disclosure',['click']]
  ]);
  expect(second.snapshotID).toBe(first.snapshotID);expect(second.revision).toBe(first.revision);
  expect(second.elements[0].targetID).toBe(first.elements[0].targetID);
  expect(JSON.stringify(first)).not.toContain('private existing query');
  expect(first.documentID).toBeTruthy();expect(first.elements[0].bounds.width).toBeGreaterThan(0);
});

test('search and snapshot never read input values including hidden credentials',async({page})=>{
  await fixture(page,`<form role="search" action="/find"><input type="search" name="q" aria-label="Search the archive"><input type="hidden" name="csrf" value="do-not-read"></form><input type="password" value="do-not-read"><input type="email" value="private@example.test"><textarea>private draft</textarea><div contenteditable="true">private edit</div>`);
  await page.evaluate(()=>Object.defineProperty(HTMLInputElement.prototype,'value',{get(){throw new Error('INPUT_VALUE_WAS_READ');},set(){throw new Error('INPUT_VALUE_WAS_WRITTEN');},configurable:true}));
  const state=await snapshot(page);expect(state.elements).toHaveLength(1);
  const result=await run(page,'executorBody',action(state,state.elements[0],'search','ancient trees'));
  expect(result).toEqual({status:'ready',navigationURL:'https://fieldguide.example/find?q=ancient+trees'});
  expect(JSON.stringify(state)).not.toContain('private');expect(JSON.stringify(state)).not.toContain('csrf');
});

test('password form, account controls, POST forms, external destinations and unsafe URL schemes are excluded',async({page})=>{
  await fixture(page,`<a href="/oak">Safe article</a><a href="https://other.example/oak">External</a><a href="javascript:alert(1)">Code</a><a href="/download" download>Download</a><a href="/logout">Log out</a><a href="/account/delete">Remove account</a><a href="/read?token=private">Token URL</a><a href="/checkout">Continue</a><a href="/ok">Place order</a><form action="/find" method="post"><input type="search" name="q" aria-label="Search"></form><form role="search"><input type="search" name="q" aria-label="Search"><input type="password"></form><input type="search" aria-label="Search without form" name="q">`);
  expect((await snapshot(page)).elements.map((e:any)=>e.label)).toEqual(['Safe article']);
});

test('authentication and credential-bearing URLs are denied before any DOM inspection',async({page})=>{
  for(const url of ['https://accounts.google.com/','https://accounts.spotify.com/en/','https://appleid.apple.com/','https://www.facebook.com/','https://fieldguide.example/signin','https://fieldguide.example/read?access_token=secret']) {
    await fixture(page,'<input type="password" value="private">',url);
    await page.evaluate(()=>{document.querySelectorAll=()=>{throw new Error('AUTH_DOM_INSPECTED');};document.getElementById=()=>{throw new Error('AUTH_DOM_INSPECTED');};});
    expect((await snapshot(page)).status).toBe('denied');
    expect((await run(page,'executorBody',{operation:'scroll_down'})).status).toBe('denied');
  }
});

test('hidden disabled inert offscreen and fully covered controls are absent',async({page})=>{
  await fixture(page,`<a href="/safe">Visible</a><a style="display:none" href="/hidden">Hidden</a><div style="opacity:0"><a href="/transparent">Transparent parent</a></div><div inert><a href="/inert">Inert</a></div><a aria-disabled="true" href="/disabled">Disabled</a><a style="position:absolute;top:1800px" href="/below">Below viewport</a><div style="position:relative;display:block;width:200px;height:70px"><a id="covered" href="/covered">Covered</a><div style="position:absolute;inset:0;z-index:50;background:white"></div></div>`);
  expect((await snapshot(page)).elements.map((e:any)=>e.label)).toEqual(['Visible']);
});

test('replaced DOM node cannot inherit the captured action even with identical markup',async({page})=>{
  await fixture(page,'<a id="result" href="/oak">Oak trees</a>');
  const state=await snapshot(page);
  await page.locator('#result').evaluate(node=>node.replaceWith(node.cloneNode(true)));
  expect((await run(page,'executorBody',action(state,state.elements[0]))).status).toBe('stale');
  const fresh=await snapshot(page);expect(fresh.elements[0].targetID).not.toBe(state.elements[0].targetID);
});

test('label href and document changes each revoke captured references',async({page})=>{
  for(const change of ['label','href','document']) {
    await fixture(page,'<a id="result" href="/oak">Oak trees</a>');
    const state=await snapshot(page);
    if(change==='label')await page.locator('#result').evaluate(node=>node.textContent='Birch trees');
    else if(change==='href')await page.locator('#result').evaluate(node=>node.setAttribute('href','/birch'));
    else await page.reload();
    expect((await run(page,'executorBody',action(state,state.elements[0]))).status).toBe('stale');
  }
});

test('execution repeats viewport hit testing so a later overlay cannot be clicked through',async({page})=>{
  await fixture(page,'<a href="/oak">Oak trees</a>');
  const state=await snapshot(page);
  await page.evaluate(()=>{const cover=document.createElement('div');cover.style.cssText='position:fixed;inset:0;z-index:999;background:white';document.body.append(cover);});
  expect((await run(page,'executorBody',action(state,state.elements[0]))).status).toBe('stale');
});

test('safe navigation returns a native destination without running link click handlers',async({page})=>{
  await fixture(page,'<a href="/oak" onclick="window.unintendedAction=true;return false">Oak trees</a>');
  const state=await snapshot(page);
  expect(await run(page,'executorBody',action(state,state.elements[0]))).toEqual({status:'ready',navigationURL:'https://fieldguide.example/oak'});
  expect(await page.evaluate(()=>(window as any).unintendedAction)).toBeUndefined();
  expect(page.url()).toBe('https://fieldguide.example/articles');
});

test('search treats arbitrary query punctuation as data and never triggers form handlers',async({page})=>{
  await fixture(page,`<form role="search" action="/search" method="get" onsubmit="window.unintendedAction=true;return false"><label>Search<input name="query" type="search"></label></form>`);
  const state=await snapshot(page),text='trees "; window.unintendedAction=true; //';
  const result=await run(page,'executorBody',action(state,state.elements[0],'search',text));
  expect(result.status).toBe('ready');expect(new URL(result.navigationURL).searchParams.get('query')).toBe(text);
  expect(await page.evaluate(()=>(window as any).unintendedAction)).toBeUndefined();
  expect(await page.locator('input').inputValue()).toBe('');
  expect((await run(page,'executorBody',action(state,state.elements[0],'search',' '))).status).toBe('denied');
  expect((await run(page,'executorBody',action(state,state.elements[0],'search','x'.repeat(501)))).status).toBe('denied');
});

test('search form mutation to POST or account submission is rejected without reading fields',async({page})=>{
  for(const change of ['method','destination','field']) {
    await fixture(page,'<form action="/search"><input type="search" aria-label="Search" name="q"></form>');
    const state=await snapshot(page);
    await page.locator('form').evaluate((form:HTMLFormElement,change)=>{if(change==='method')form.method='post';else if(change==='destination')form.action='/checkout';else {const password=document.createElement('input');password.type='password';form.append(password);}},change);
    expect((await run(page,'executorBody',action(state,state.elements[0],'search','oak'))).status).toBe('stale');
  }
});

test('disclosures require native semantic controls and old expanded-state references expire',async({page})=>{
  await fixture(page,`<details id="details"><summary>Leaf shapes</summary><p>Details</p></details><button type="button" aria-expanded="false" aria-controls="region" onclick="this.setAttribute('aria-expanded','true')">Growing conditions</button><section id="region"></section><button type="submit" aria-expanded="false" aria-controls="region">Submit order</button><div role="button" aria-expanded="false" aria-controls="region">Untrusted arbitrary button</div>`);
  const state=await snapshot(page);expect(state.elements.map((e:any)=>e.label)).toEqual(['Leaf shapes','Growing conditions']);
  expect(await run(page,'executorBody',action(state,state.elements[0]))).toEqual({status:'executed'});
  expect(await page.locator('#details').evaluate((node:HTMLDetailsElement)=>node.open)).toBe(true);
  expect((await run(page,'executorBody',action(state,state.elements[0]))).status).toBe('stale');
});

test('scrolling uses bounded fixed operations and invalidates old viewport snapshots',async({page})=>{
  await fixture(page,'<a href="/oak">Oak trees</a><div style="height:4000px"></div>');
  const state=await snapshot(page),result=await run(page,'executorBody',action(state,null,'scroll_down'));
  expect(result.status).toBe('executed');expect(result.changed).toBe(true);expect(result.scrollY).toBeGreaterThan(0);expect(result.scrollY).toBeLessThanOrEqual(800);
  expect((await run(page,'executorBody',action(state,state.elements[0]))).status).toBe('stale');
  const current=await snapshot(page);expect((await run(page,'executorBody',action(current,null,'scroll_up'))).scrollY).toBe(0);
});

test('executor rejects forged target identity fingerprint or operation',async({page})=>{
  await fixture(page,'<a href="/oak">Oak trees</a>');
  const state=await snapshot(page),request=action(state,state.elements[0]);
  expect((await run(page,'executorBody',{...request,targetID:'missing'})).status).toBe('notFound');
  expect((await run(page,'executorBody',{...request,targetFingerprint:'forged'})).status).toBe('stale');
  expect((await run(page,'executorBody',{...request,operation:'fill'})).status).toBe('denied');
  expect((await run(page,'executorBody',{...request,operation:'search',text:'hello'})).status).toBe('denied');
});

test('snapshots and retained references are bounded to eighty visible controls',async({page})=>{
  await fixture(page,`<style>a{width:70px;margin:1px;min-height:20px}</style>${Array.from({length:200},(_,index)=>`<a href="/article/${index}">Item ${index}</a>`).join('')}`);
  const state=await snapshot(page);expect(state.elements).toHaveLength(80);
  expect(await page.evaluate(()=>(globalThis as any).__novaBrowserNodes.nodes.size)).toBe(80);
  expect(new Set(state.elements.map((item:any)=>item.targetID)).size).toBe(80);
});
