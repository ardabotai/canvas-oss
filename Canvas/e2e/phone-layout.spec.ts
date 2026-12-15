import {test,expect} from '@playwright/test';
const definition=(id:string)=>({id,version:1,title:id,description:id,examples:[],paramsSchema:{},dataAdapters:[],actions:id==='timer'?['timer.pause','timer.cancel']:[],renderer:id});
const weather={location:'Boston',temperature:72,unit:'F',weatherCode:1,high:74,low:62,humidity:64,windSpeed:8,current:{time:'2026-09-19T12:00'},hourly:Array.from({length:12},(_,i)=>({time:`2026-09-19T${String(i+10).padStart(2,'0')}:00`,temperature:70+i})),daily:{time:Array.from({length:7},(_,i)=>`2026-09-${19+i}`),temperature_2m_max:[74,75,71,70,69,72,74],temperature_2m_min:[60,61,62,58,56,59,61],weather_code:[0,1,3,61,0,1,0],precipitation_probability_max:[0,5,20,80,0,5,0]}};
for(const viewport of [{width:393,height:620},{width:320,height:460},{width:740,height:280}]) {
 test(`phone weather and timer fill ${viewport.width}x${viewport.height} without scrolling`,async({page})=>{
  await page.setViewportSize(viewport);await page.goto('/');await page.waitForFunction(()=>!!window.lensNext);
  for(const [id,params,value] of [['weather',{},weather],['weather',{period:'week'},weather],['timer',{seconds:300},{}]] as const){
   await page.evaluate(({id,params,value,definition})=>window.lensNext.update?.({mode:'phone',nativeChrome:true,catalog:[definition],scene:{id:'phone',revision:1,layout:'focus',focusedInstanceID:id,preview:false,instances:[{id,definitionID:id,definitionVersion:1,title:id==='weather'?'Boston':'Tea timer',params,data:{status:'ready',value,sources:[],fetchedAt:1789833600}}]}}),{id,params,value,definition:definition(id)});
   await expect(page.getByRole('heading')).toBeVisible();
   await expect(page.locator('.app-header')).toBeHidden();
   const geometry=await page.locator('.view-panel').evaluate(panel=>{
    const r=panel.getBoundingClientRect();
    const overflowing=[panel,...panel.querySelectorAll('*')].filter(el=>{
     const style=getComputedStyle(el);if(style.display==='none'||!(el instanceof HTMLElement))return false;
     return el.clientHeight>0&&el.scrollHeight>el.clientHeight+2 && ['auto','scroll','hidden'].includes(style.overflowY);
    }).map(el=>el.className);
    const clipped=[...panel.querySelectorAll('button,.sources,.weather-details,.forecast-times,.forecast-day,.timer-note')].filter(el=>{const b=el.getBoundingClientRect();return b.height>0&&(b.bottom>r.bottom+1||b.right>r.right+1||b.left<r.left-1);}).map(el=>el.className);
    return {width:r.width,height:r.height,overflowing,clipped};
   });
   expect(geometry).toEqual({width:viewport.width,height:viewport.height,overflowing:[],clipped:[]});
  }
  await page.screenshot({path:`../reports/local/phone-timer-${viewport.width}.png`});
 });
}
test('long phone answers turn pages without moving the component',async({page})=>{
 await page.setViewportSize({width:393,height:560});await page.goto('/');await page.waitForFunction(()=>!!window.lensNext);
 await page.evaluate(definition=>window.lensNext.update?.({mode:'phone',nativeChrome:true,catalog:[definition],scene:{id:'phone',revision:1,layout:'focus',focusedInstanceID:'answer',preview:false,instances:[{id:'answer',definitionID:'answer',definitionVersion:1,title:'A long answer',params:{},data:{status:'ready',value:{text:'Readable content with every word preserved. '.repeat(120)+'Final sentence.'},sources:[]}}]}}),definition('answer'));
 const next=page.getByRole('button',{name:'Next page'});
 await expect(next).toBeEnabled();
 const bounds=await page.locator('.view-panel').boundingBox();
 for(let i=0;i<30&&await next.isEnabled();i++)await next.click();
 await expect(next).toBeDisabled();
 const visibleEnd=await page.locator('.generic-view p').evaluate(p=>{const text=p.firstChild!;const range=document.createRange();range.setStart(text,text.textContent!.length-15);range.setEnd(text,text.textContent!.length);const r=range.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight;});
 expect(visibleEnd).toBe(true);
 expect(await page.locator('.view-panel').boundingBox()).toEqual(bounds);
 await page.getByRole('button',{name:'Previous page'}).click();
 await expect(next).toBeEnabled();
});

for(const [viewport,safeArea] of [
 [{width:402,height:874},{top:62,right:0,bottom:34,left:0}],
 [{width:874,height:402},{top:0,right:62,bottom:21,left:62}],
] as const){
 test(`phone surfaces cover the physical ${viewport.width}x${viewport.height} display`,async({page})=>{
  await page.setViewportSize(viewport);await page.goto('/');await page.waitForFunction(()=>!!window.lensNext);
  await page.evaluate(({safeArea,weather,definition})=>window.lensNext.update?.({mode:'phone',nativeChrome:true,safeArea,catalog:[definition],scene:{id:'edge',revision:1,layout:'focus',focusedInstanceID:'weather',preview:false,instances:[{id:'weather',definitionID:'weather',definitionVersion:1,title:'Boston',params:{},data:{status:'ready',value:weather,sources:[]}}]}}),{safeArea,weather,definition:definition('weather')});
  await expect(page.getByRole('heading')).toBeVisible();
  expect(await page.locator('.view-panel').boundingBox()).toEqual({x:0,y:0,...viewport});
  const content=await page.locator('.weather-view').boundingBox();
  expect(content!.x).toBeGreaterThanOrEqual(safeArea.left);
  expect(content!.y).toBeGreaterThanOrEqual(safeArea.top);
  expect(content!.y+content!.height).toBeLessThanOrEqual(viewport.height-safeArea.bottom);
 });
}

for(const [viewport,safeArea] of [
 [{width:402,height:874},{top:62,right:0,bottom:34,left:0}],
 [{width:874,height:402},{top:0,right:62,bottom:21,left:62}],
] as const) test(`weather details and sources avoid the conversation pull handle at ${viewport.width}x${viewport.height}`,async({page})=>{
 await page.setViewportSize(viewport);await page.goto('/');await page.waitForFunction(()=>!!window.lensNext);
 for(const period of ['today','week']){
  await page.evaluate(({safeArea,weather,definition,period})=>window.lensNext.update?.({mode:'phone',nativeChrome:true,safeArea,catalog:[definition],scene:{id:'ptt',revision:1,layout:'focus',focusedInstanceID:'weather',preview:false,instances:[{id:'weather',definitionID:'weather',definitionVersion:1,title:'Boston',params:{period},data:{status:'ready',value:{...weather,location:'Boston, Massachusetts, US',timezone:'America/New_York'},sources:[{id:'weather',title:'Weather source',url:'https://api.open-meteo.com'},{id:'location',title:'Location source',url:'https://geonames.org'}],fetchedAt:1789833600}}]}}),{safeArea,weather,definition:definition('weather'),period});
  await expect(page.getByRole('heading',{name:'Boston, Massachusetts, US'})).toBeVisible();
  await expect(page.locator('.weather-city')).toHaveText('Boston');
  await expect(page.locator('.weather-region')).toHaveText('Massachusetts, US');
  const layout=await page.locator('.weather-view').evaluate((view,{bottom})=>{
   const limit=innerHeight-bottom-44;
   const visible=[...view.querySelectorAll('h1,p,button,.weather-freshness,.temperature,.high-low,.forecast-times,.forecast-day,.weather-details,.sources')].filter(el=>el.getBoundingClientRect().height>0);
   return {violations:visible.filter(el=>{const r=el.getBoundingClientRect();return r.bottom>limit+1||r.left<0||r.right>innerWidth}).map(el=>el.className),overflow:view.scrollHeight>view.clientHeight+2};
  },{bottom:safeArea.bottom});
  expect(layout).toEqual({violations:[],overflow:false});
  await page.screenshot({path:`../reports/local/weather-ptt-${viewport.width}-${period}.png`});
 }
});
