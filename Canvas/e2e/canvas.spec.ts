import {test,expect,type Page} from '@playwright/test';
const definition={id:'weather',version:1,title:'Weather',description:'Weather',examples:[],paramsSchema:{},dataAdapters:['weather'],actions:['source.open'],renderer:'weather'};
const weather={id:'weather-one',definitionID:'weather',definitionVersion:1,title:'New York',params:{location:'New York'},data:{status:'ready',value:{location:'New York',temperature:72,unit:'F',weatherCode:1,high:74,low:62,humidity:64,windSpeed:8,hourly:[{time:'2026-09-18T12:00',temperature:72},{time:'2026-09-18T15:00',temperature:74},{time:'2026-09-18T18:00',temperature:69}]},sources:[{id:'meteo',title:'Open-Meteo',url:'https://open-meteo.com',fetchedAt:1789747200}],fetchedAt:1789747200}};
const scene=(revision=1,instances:any[]=[weather],layout='focus')=>({id:'test',revision,instances,focusedInstanceID:instances[0]?.id,layout,preview:false});
async function boot(page:Page,path='/'){await page.addInitScript(()=>{(window as any).__messages=[];(window as any).webkit={messageHandlers:{lens:{postMessage:(message:unknown)=>(window as any).__messages.push(message)}}};(window as any).__audioCalls=0;HTMLMediaElement.prototype.play=async function(){(window as any).__audioCalls++;};});await page.goto(path);await page.waitForFunction(()=>!!window.lensNext);}
async function update(page:Page,state:any){await page.evaluate(state=>window.lensNext.update?.(state),state);}
test('home remains quiet and submits a typed intent',async({page})=>{await boot(page);await expect(page).toHaveTitle('Canvas');await expect(page.getByRole('button',{name:'Canvas home'})).toBeVisible();await expect(page.getByText('Speak naturally with the microphone on, or hold Space.')).toBeVisible();await expect(page.getByRole('heading',{name:'What’s on your mind?'})).toBeVisible();await page.getByRole('textbox',{name:'Ask Canvas'}).fill('Weather in Boston');await page.getByRole('button',{name:'Send',exact:true}).click();expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'intent',payload:{text:'Weather in Boston'}});expect(await page.evaluate(()=>(window as any).__audioCalls)).toBe(0);});
test('useful weather paint, stale scenes and focus/split layouts',async({page})=>{await boot(page);await update(page,{scene:scene(3),catalog:[definition]});await expect(page.getByRole('heading',{name:'New York'})).toBeVisible();await expect.poll(()=>page.evaluate(()=>(window as any).__messages.filter((m:any)=>m.type==='render.receipt').length)).toBeGreaterThan(0);await update(page,{scene:scene(2,[])});await expect(page.getByRole('heading',{name:'New York'})).toBeVisible();await update(page,{scene:scene(4,[weather,{...weather,id:'boston',title:'Boston',data:{...weather.data,value:{...weather.data.value,location:'Boston'}}}],'split')});await expect(page.getByRole('heading',{name:'Boston'})).toBeVisible();await page.screenshot({path:'test-results/weather-split.png'});expect(await page.evaluate(()=>(window as any).__audioCalls)).toBe(0);});
test('loading does not claim useful paint and error does not masquerade as data',async({page})=>{await boot(page);await update(page,{scene:scene(1,[{...weather,data:{status:'loading',value:{},sources:[]}}]),catalog:[definition]});await expect(page.getByText('Bringing your view into focus…')).toBeVisible();await page.waitForTimeout(120);expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(false);await update(page,{scene:scene(2,[{...weather,data:{status:'unavailable',value:{},sources:[],message:'Weather is offline.'}}])});await expect(page.getByText('Weather is offline.')).toBeVisible();});
test('search actions preserve native authority and never autoplay discovery',async({page})=>{await boot(page);const mediaDef={...definition,id:'media',renderer:'media',actions:['source.open']};const media={...weather,id:'media-one',definitionID:'media',title:'Ocean films',data:{status:'ready',value:{items:[{id:'1',title:'The ocean',url:'https://example.com/ocean',mediaURL:'https://example.com/ocean.mp4',summary:'A verified media source.'}]},sources:[]}};await update(page,{scene:scene(1,[media]),catalog:[mediaDef]});await page.getByRole('button',{name:'The ocean'}).click();expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'action.request',payload:{instanceID:'media-one',definitionVersion:1,action:'source.open',parameters:{index:1,url:'https://example.com/ocean'}}});expect(await page.evaluate(()=>(window as any).__audioCalls)).toBe(0);});

const artifact=(source:string,id='orbital')=>({id,definition:{id:'generated-orbital',version:1,title:'Orbit',description:'Interactive orbit',examples:['Show an orbit'],paramsSchema:{},dataAdapters:[],actions:['set_params'],renderer:'generated',artifactID:id},source,initialParams:{speed:1},examples:[{speed:2}],sources:[]});
async function sendArtifact(page:Page,source:string,revision=1,extra:any={}){await page.evaluate(({artifact,revision,extra})=>window.lensNext.artifact?.({artifact,sceneRevision:revision,instanceID:'generated-one',...extra}),{artifact:artifact(source),revision,extra});}
test('artifact compiles offline, validates examples, preserves React state and emits validated actions',async({page})=>{
  await boot(page,'/artifact.html');const source=`import React,{useState} from 'react';export default function Orbit({params,actions}){const [count,setCount]=useState(0);return <div><h1>Orbit {params.speed}</h1><button onClick={()=>setCount(count+1)}>Count {count}</button><button onClick={()=>actions.setParams({speed:3})}>Faster</button></div>}`;
  await sendArtifact(page,source);await expect(page.getByRole('heading',{name:'Orbit 1'})).toBeVisible();await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(true);
  await page.getByRole('button',{name:'Count 0'}).click();await sendArtifact(page,source,2,{params:{speed:3}});await expect(page.getByRole('heading',{name:'Orbit 3'})).toBeVisible();await expect(page.getByRole('button',{name:'Count 1'})).toBeVisible();await page.getByRole('button',{name:'Faster'}).click();expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'action.request',payload:{instanceID:'generated-one',definitionVersion:1,action:'set_params',parameters:{speed:3}}});await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.heartbeat'&&m.payload.sceneRevision===2))).toBe(true);
});
test('artifact rejects forbidden imports without useful paint',async({page})=>{await boot(page,'/artifact.html');await sendArtifact(page,"import anything from 'https://evil.invalid/script.js'; export default ()=> <p>{anything}</p>");await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='error'))).toBe(true);expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(false);});
test('artifact reports component failures without paint',async({page})=>{await boot(page,'/artifact.html');await sendArtifact(page,"export default function Broken(){throw new Error('Synthetic render failure')}");await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='error'&&m.payload.message.includes('Synthetic render failure')))).toBe(true);expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(false);});
test('artifact denies undeclared actions and external network access',async({page})=>{await boot(page,'/artifact.html');await sendArtifact(page,"export default function Safe({actions}){return <button onClick={()=>{try{actions.request('shell',{command:'no'})}catch(error){document.getElementById('result').textContent=error.message}}}>Try unavailable action<span id='result'/></button>}");await page.getByRole('button',{name:'Try unavailable action'}).click();await expect(page.getByText('Action unavailable: shell')).toBeVisible();expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='action.request'))).toBe(false);expect(await page.evaluate(async()=>{try{await fetch('https://example.com');return 'allowed';}catch{return 'denied';}})).toBe('denied');});
test('timer pause and saved view opening use deterministic native actions',async({page})=>{
  await boot(page);const timerDef={...definition,id:'timer',renderer:'timer',actions:['timer.pause','timer.resume','timer.cancel']};
  const timer={...weather,id:'timer-one',definitionID:'timer',title:'Tea',params:{seconds:300,endsAt:Date.now()/1000+300,label:'Tea'},data:{status:'ready',value:{},sources:[]}};
  await update(page,{scene:scene(1,[timer]),catalog:[timerDef]});await expect(page.getByRole('heading',{name:'Tea'})).toBeVisible();await page.getByRole('button',{name:'Pause',exact:true}).click();expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'action.request',payload:{instanceID:'timer-one',definitionVersion:1,action:'timer.pause',parameters:{}}});
  const saved={...weather,id:'saved-one',definitionID:'saved',title:'Saved views',data:{status:'ready',value:{views:[{id:'a',definitionID:'orbit',title:'Orbital motion',description:'Your model'}]},sources:[]}};
  await update(page,{scene:scene(2,[saved]),catalog:[{...definition,id:'saved',renderer:'saved',actions:['saved.open']}]});await page.getByRole('button',{name:/Orbital motion/}).click();expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'action.request',payload:{instanceID:'saved-one',definitionVersion:1,action:'saved.open',parameters:{definitionID:'orbit'}}});
});
test('off-screen authored pages unmount and restore timers from absolute deadlines',async({page})=>{
  const start=new Date('2026-09-19T16:00:00Z');
  await page.clock.setFixedTime(start);await boot(page);
  const timer={...weather,id:'timer-one',definitionID:'timer',title:'Tea',params:{seconds:300,endsAt:start.getTime()/1000+300},data:{status:'ready',value:{},sources:[]}};
  const snapshot={scene:scene(1,[timer]),catalog:[{...definition,id:'timer',renderer:'timer',actions:['timer.pause','timer.cancel']}]};
  await update(page,snapshot);await expect(page.locator('.timer-value strong')).toHaveText('5:00');
  await page.evaluate(()=>window.lensNext.visibility?.(false));await expect(page.locator('#root')).toBeEmpty();
  await page.clock.setFixedTime(new Date(start.getTime()+30_000));
  await update(page,snapshot);await expect(page.locator('.timer-value strong')).toHaveText('4:30');
  await page.getByRole('button',{name:'Pause',exact:true}).click();
  expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'action.request',payload:{instanceID:'timer-one',definitionVersion:1,action:'timer.pause',parameters:{}}});
});
test('tomorrow uses forecast data and week displays daily values',async({page})=>{
  await boot(page);const data={status:'ready',sources:[],value:{location:'Boston',current:{time:'2026-09-18T12:00',temperature_2m:60,weather_code:0},current_units:{temperature_2m:'°F'},daily:{time:['2026-09-18','2026-09-19'],temperature_2m_max:[65,78],temperature_2m_min:[50,54],weather_code:[0,61],precipitation_probability_max:[0,80]}}};
  await update(page,{scene:scene(1,[{...weather,title:'Boston',params:{period:'tomorrow'},data}]),catalog:[definition]});await expect(page.getByText('Tomorrow’s forecast')).toBeVisible();await expect(page.locator('.temperature')).toContainText('78');await expect(page.getByText('HUMIDITY')).toHaveCount(0);
  await update(page,{scene:scene(2,[{...weather,title:'Boston',params:{period:'week'},data}])});await expect(page.locator('.forecast-day')).toHaveCount(2);await expect(page.locator('.daily-forecast')).toContainText('80%');
});
test('a failing representative example blocks artifact retention',async({page})=>{await boot(page,'/artifact.html');await sendArtifact(page,"export default function Example({params}){if(params.speed===2)throw new Error('Example rejected');return <p>Initial works</p>}");await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='error'&&m.payload.message.includes('Example rejected')))).toBe(true);expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(false);});
test('runtime failures after paint are reported to host recovery',async({page})=>{await boot(page,'/artifact.html');await sendArtifact(page,"export default function Example(){return <button onClick={()=>{throw new Error('Later failure')}}>Break view</button>}");await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(true);await page.getByRole('button',{name:'Break view'}).click();await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='error'&&m.payload.message.includes('Later failure')))).toBe(true);});
test('bundled D3 and Three imports need no remote module fetch',async({page})=>{await boot(page,'/artifact.html');const external:string[]=[];page.on('request',request=>{if(request.url().startsWith('http')&&!request.url().startsWith('http://127.0.0.1:4178'))external.push(request.url());});await sendArtifact(page,"import {scaleLinear} from 'd3'; import {Vector3} from 'three';export default function Libraries(){return <h1>Scale {scaleLinear().domain([0,10]).range([0,100])(2)} · Vector {new Vector3(3,4,0).length()}</h1>}");await expect(page.getByRole('heading',{name:'Scale 20 · Vector 5'})).toBeVisible();await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(true);expect(external).toEqual([]);});
test('invisible content cannot claim a useful generated paint',async({page})=>{await boot(page,'/artifact.html');await sendArtifact(page,"export default function Invisible(){return <p style={{display:'none'}}>Invisible</p>}");await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='error'))).toBe(true);expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.status==='paint'))).toBe(false);});
test('native chrome removes duplicate menus and input while preserving focus arbitration',async({page})=>{
  await boot(page);await page.getByRole('textbox',{name:'Ask Canvas'}).focus();
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.filter((message:any)=>message.type==='input.focus').at(-1)?.payload.editing)).toBe(true);
  await update(page,{nativeChrome:true,scene:scene(1),catalog:[definition]});
  await expect(page.getByRole('textbox',{name:'Ask Canvas'})).toHaveCount(0);await expect(page.locator('.bottom-status')).toHaveCount(0);
  await expect(page.locator('.app-header')).toBeHidden();await expect(page.getByRole('button',{name:'Back',exact:true})).toBeHidden();
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.filter((message:any)=>message.type==='input.focus').at(-1)?.payload.editing)).toBe(false);
});
test('generated text fields and contenteditable report editing without swallowing spaces',async({page})=>{
  await boot(page,'/artifact.html');await sendArtifact(page,"export default function Inputs(){return <section><textarea aria-label='Notes'/><div role='textbox' aria-label='Editable note' contentEditable suppressContentEditableWarning>Start</div><button>Done</button></section>}");
  await page.getByRole('textbox',{name:'Notes',exact:true}).fill('Two words');
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.filter((message:any)=>message.type==='input.focus').at(-1)?.payload.editing)).toBe(true);
  await expect(page.getByRole('textbox',{name:'Notes',exact:true})).toHaveValue('Two words');
  await page.getByRole('textbox',{name:'Editable note'}).focus();
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.filter((message:any)=>message.type==='input.focus').at(-1)?.payload.editing)).toBe(true);
  await page.getByRole('button',{name:'Done',exact:true}).focus();
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.filter((message:any)=>message.type==='input.focus').at(-1)?.payload.editing)).toBe(false);
});
test('a fresh surface recovers the same artifact after a parameter render failure',async({page})=>{
  const source="export default function Parameters({params}){if(params.speed===9)throw new Error('Unsupported visual state');return <h1>Working speed {params.speed}</h1>}";
  await boot(page,'/artifact.html');await sendArtifact(page,source,1,{params:{speed:1}});
  await expect(page.getByRole('heading',{name:'Working speed 1'})).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((message:any)=>message.type==='render.receipt'&&message.payload.status==='paint'))).toBe(true);
  await sendArtifact(page,source,2,{params:{speed:9}});
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((message:any)=>message.type==='render.receipt'&&message.payload.sceneRevision===2&&message.payload.status==='error'))).toBe(true);
  // Mirrors CanvasHost's disposal on error: native rollback recreates this document,
  // retaining the same artifact identity and restoring the last working parameters.
  await page.reload();await page.waitForFunction(()=>!!window.lensNext);
  await sendArtifact(page,source,3,{params:{speed:1}});
  await expect(page.getByRole('heading',{name:'Working speed 1'})).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((message:any)=>message.type==='render.receipt'&&message.payload.sceneRevision===3&&message.payload.artifactID==='orbital'&&message.payload.status==='paint'))).toBe(true);
  await expect(page.getByText('This canvas couldn’t finish rendering.')).toHaveCount(0);
});
test('specific native weather date selects its forecast rather than current weather',async({page})=>{
  await boot(page);const data={status:'ready',sources:[],value:{location:'Boston',current:{temperature_2m:60,weather_code:0},current_units:{temperature_2m:'°F'},daily:{time:['2026-09-18','2026-09-19','2026-09-20'],temperature_2m_max:[65,78,81],temperature_2m_min:[50,54,61],weather_code:[0,61,0]}}};
  await update(page,{scene:scene(1,[{...weather,title:'Boston',params:{date:'2026-09-20'},data}]),catalog:[definition]});
  await expect(page.getByText('2026-09-20')).toBeVisible();await expect(page.locator('.temperature')).toContainText('81');await expect(page.getByText('HUMIDITY')).toHaveCount(0);
});

test('shared controls stay monochrome across display gamuts and preserve HDR artwork policy',async({page,browserName})=>{
 await boot(page,'/artifact.html');
 await sendArtifact(page,"export default function Color(){return <main style={{background:'var(--bg)'}}><h1 style={{color:'var(--mint)'}}>Color study</h1><button>Control</button><canvas aria-label='Artwork'/></main>}");
 await expect(page.getByRole('heading',{name:'Color study'})).toBeVisible();
 const session=browserName==='chromium'?await page.context().newCDPSession(page):undefined;
 for(const gamut of session?['srgb','p3']:['actual']){
  if(session)await session.send('Emulation.setEmulatedMedia',{features:[{name:'color-gamut',value:gamut}]});
  const policy=await page.evaluate(()=>{
   const root=getComputedStyle(document.documentElement);
   return {
    p3:CSS.supports('color','color(display-p3 1 0 0)')&&matchMedia('(color-gamut: p3)').matches,
    accent:root.getPropertyValue('--mint').trim(),
    renderedAccent:getComputedStyle(document.querySelector('h1')!).color,
    supportsHDRPolicy:CSS.supports('dynamic-range-limit','no-limit'),
    artwork:getComputedStyle(document.querySelector('canvas')!).getPropertyValue('dynamic-range-limit'),
    control:getComputedStyle(document.querySelector('button')!).getPropertyValue('dynamic-range-limit'),
   };
  });
  expect(policy.accent).toBe('#ffffff');
  expect(policy.renderedAccent).toBe('rgb(255, 255, 255)');
  if(policy.supportsHDRPolicy){expect(policy.artwork).toBe('no-limit');expect(policy.control).toBe('standard');}
 }
 await session?.detach();
});

test('phone navigation admits background swipes and leaves control gestures with components',async({page})=>{
  await boot(page,'/artifact.html');
  await sendArtifact(page,"export default function Touches(){return <main><h1>Touch canvas</h1><button>Tap me</button><input aria-label='Value' type='range'/><div data-nova-gesture='true'>Drawing surface</div></main>}",1,{presentation:'phone',safeArea:{top:60,right:0,bottom:34,left:0}});
  await expect(page.getByRole('button',{name:'Tap me'})).toBeVisible();
  const swipe=async(selector:string,x:number,y:number)=>page.locator(selector).first().evaluate((element,{x,y})=>{
    element.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1,isPrimary:true,clientX:200,clientY:400}));
    element.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1,isPrimary:true,clientX:200+x,clientY:400+y}));
  },{x,y});
  const navigations=()=>page.evaluate(()=>(window as any).__messages.filter((m:any)=>m.type==='input.navigation').map((m:any)=>m.payload.action));
  for(const selector of ['button','input','[data-nova-gesture]']) {await swipe(selector,0,220);await swipe(selector,-220,0);}
  expect(await navigations()).toEqual([]);
  await swipe('h1',0,220);await swipe('h1',-220,0);await swipe('h1',220,0);
  expect(await navigations()).toEqual(['overview','next','previous']);
  await swipe('h1',-180,-170); // Ambiguous diagonal is not navigation.
  expect(await navigations()).toHaveLength(3);
  await page.locator('h1').evaluate(element=>{
    element.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1,isPrimary:true,clientX:200,clientY:400}));
    element.dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,pointerId:1}));
    element.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1,isPrimary:true,clientX:200,clientY:700}));
  });
  expect(await navigations()).toHaveLength(3);
});

test('built-in phone components offer the same component overview swipe',async({page})=>{
  await boot(page);await update(page,{scene:scene(1),catalog:[definition],mode:'phone',nativeChrome:true,safeArea:{top:60,right:0,bottom:34,left:0}});
  await page.getByRole('heading',{name:'New York'}).evaluate(element=>{
    element.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1,isPrimary:true,clientX:200,clientY:400}));
    element.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1,isPrimary:true,clientX:200,clientY:700}));
  });
  expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='input.navigation'&&m.payload.action==='overview'))).toBe(true);
});


test('full screen artwork canvas allows swipes while marked drawing canvas owns gestures',async({page})=>{
  await boot(page,'/artifact.html');
  await sendArtifact(page,"export default function Art(){return <main><canvas aria-label='Art' style={{position:'absolute',inset:0,width:'100%',height:'100%',background:'#234'}}/></main>}",1,{presentation:'phone',safeArea:{top:60,right:0,bottom:34,left:0}});
  const canvas=page.locator('canvas');await expect(canvas).toBeVisible();
  const swipe=async(x:number,y:number)=>canvas.evaluate((element,{x,y})=>{
    element.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:7,isPrimary:true,clientX:200,clientY:300}));
    element.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:7,isPrimary:true,clientX:200+x,clientY:300+y}));
  },{x,y});
  const actions=()=>page.evaluate(()=>(window as any).__messages.filter((m:any)=>m.type==='input.navigation').map((m:any)=>m.payload.action));
  await swipe(-150,0);await swipe(150,0);await swipe(0,180);await swipe(0,-180);
  expect(await actions()).toEqual(['next','previous','overview','conversation']);
  await canvas.evaluate(el=>el.setAttribute('data-nova-gesture','true'));
  await swipe(-150,0);await swipe(0,180);await swipe(0,-180);expect(await actions()).toHaveLength(4);
  await canvas.evaluate(el=>{el.removeAttribute('data-nova-gesture');el.parentElement!.setAttribute('data-nova-gesture','true');});
  await swipe(-150,0);expect(await actions()).toHaveLength(4);
});


test('saved legacy tap-only fullscreen canvas gains swipes without regeneration',async({page})=>{
 await boot(page,'/artifact.html');
 const source=`import React from 'react';export default function Art(){const [open,setOpen]=React.useState(false);return <main><div data-nova-gesture="true" onClick={()=>setOpen(s=>!s)} style={{position:'absolute',inset:0}}><canvas style={{width:'100%',height:'100%',background:'#234'}}/></div>{open&&<button style={{position:'absolute',top:100}}>Canvas controls</button>}</main>}`;
 await sendArtifact(page,source,1,{presentation:'phone',safeArea:{top:60,right:0,bottom:34,left:0}});
 const canvas=page.locator('canvas');await expect(canvas).toBeVisible();
 await expect(canvas.locator('..')).toHaveAttribute('data-nova-gesture','tap');
 await canvas.click({position:{x:200,y:200}});await expect(page.getByRole('button',{name:'Canvas controls'})).toBeVisible();
 for(const [x,y] of [[-180,0],[180,0],[0,180]])await canvas.evaluate((el,{x,y})=>{el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,isPrimary:true,pointerId:1,clientX:200,clientY:200}));el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,isPrimary:true,pointerId:1,clientX:200+x,clientY:200+y}));},{x,y});
 expect(await page.evaluate(()=>(window as any).__messages.filter((m:any)=>m.type==='input.navigation').map((m:any)=>m.payload.action))).toEqual(['next','previous','overview']);
 await canvas.click({position:{x:200,y:200}});await expect(page.getByRole('button',{name:'Canvas controls'})).toBeHidden();
});

test('bound source snapshots repaint in place and keep partial failures honest',async({page})=>{
  await boot(page,'/artifact.html');
  const source="import React from 'react'; export default function Live({data}){const [note,setNote]=React.useState('');return <main><h1>Connected dashboard</h1><input aria-label='Local note' value={note} onChange={e=>setNote(e.target.value)}/><p>Price: {data.adapters.market.value.price}</p><p role='status'>{data.adapters.repo.status==='error'?'Reconnect GitHub':'Repository ready'}</p></main>}";
  const generated=artifact(source,'bound-sources');
  (generated.definition as any).sourceBindings=[{alias:'market',sourceID:'coinbase.ticker',version:1,parameters:{product:'BTC-USD'}},{alias:'repo',sourceID:'github.repository',version:1,connectionID:'fixture-account',parameters:{owner:'team',repository:'repo'}}];
  const publish=async(price:number,status:string)=>page.evaluate(({generated,price,status})=>window.lensNext.artifact?.({artifact:generated,sceneRevision:1,instanceID:'bound-one',data:{adapters:{market:{status:'ready',value:{price},sources:[],fetchedAt:100},repo:{status,value:{},sources:[],message:status==='error'?'Reconnect GitHub':undefined}}}}),{generated,price,status});
  await publish(100,'ready');await expect(page.getByText('Price: 100')).toBeVisible();
  // Admission mounts validation examples before the retained interactive instance.
  await expect.poll(()=>page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.artifactID==='bound-sources'&&m.payload.status==='paint'))).toBe(true);
  await page.getByRole('textbox',{name:'Local note'}).fill('Keep this control');
  await publish(102,'error');await expect(page.getByText('Price: 102')).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Local note'})).toHaveValue('Keep this control');
  await expect(page.getByRole('status')).toHaveText('Reconnect GitHub');
  await publish(103,'ready');await expect(page.getByRole('status')).toHaveText('Repository ready');
  await expect(page.getByRole('textbox',{name:'Local note'})).toHaveValue('Keep this control');
});

test('legacy phone components keep bottom controls above native navigation',async({page})=>{
  await page.setViewportSize({width:402,height:874});await boot(page,'/artifact.html');
  await sendArtifact(page,"export default function Legacy(){return <main style={{display:'flex',flexDirection:'column',justifyContent:'flex-end'}}><button>Legacy bottom action</button></main>}",1,{presentation:'phone',safeArea:{top:62,right:0,bottom:34,left:0}});
  const button=page.getByRole('button',{name:'Legacy bottom action'});await expect(button).toBeVisible();
  const bounds=await button.boundingBox();expect(bounds!.y+bounds!.height).toBeLessThanOrEqual(874-34-44);
});
