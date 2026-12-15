import {test,expect,type Page} from '@playwright/test';
const definition={id:'weather',version:1,title:'Weather',description:'Weather',examples:[],paramsSchema:{},dataAdapters:[],actions:['source.open'],renderer:'weather'};
const view=(id:number)=>({id:`weather-${id}`,definitionID:'weather',definitionVersion:1,title:`City ${id}`,params:{},data:{status:'ready',fetchedAt:Date.now()/1000,value:{location:`City ${id}`,temperature:72,unit:'F',humidity:64,windSpeed:8,hourly:[{time:'2026-09-18T12:00',temperature:72},{time:'2026-09-18T15:00',temperature:74}]},sources:[]}});
async function update(page:Page,count:number,focus=0){await page.evaluate(({definition,count,views,focus})=>window.lensNext.update?.({nativeChrome:true,scene:{id:'screen',revision:count+10,layout:'grid',instances:views,focusedInstanceID:`weather-${focus}`,preview:false},catalog:[definition]}),{definition,count,views:Array.from({length:count},(_,i)=>view(i)),focus});}
for(const viewport of [{width:1920,height:1080},{width:3840,height:2160}]){
  test(`one through four components cover every pixel at ${viewport.width}`,async({page})=>{
    await page.setViewportSize(viewport);await page.goto('/');
    for(let count=1;count<=4;count++){
      await update(page,count);await expect(page.locator('.view-panel')).toHaveCount(count);
      const boxes=await page.locator('.view-panel').evaluateAll(nodes=>nodes.map(n=>{const r=n.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,size:n.getAttribute('data-size')};}));
      expect(boxes.reduce((area,b)=>area+b.w*b.h,0)).toBe(viewport.width*viewport.height);
      for(const [i,b] of boxes.entries()){
        expect(b.x).toBeGreaterThanOrEqual(0);expect(b.y).toBeGreaterThanOrEqual(0);expect(b.x+b.w).toBeLessThanOrEqual(viewport.width);expect(b.y+b.h).toBeLessThanOrEqual(viewport.height);
        for(const c of boxes.slice(i+1))expect(Math.max(0,Math.min(b.x+b.w,c.x+c.w)-Math.max(b.x,c.x))*Math.max(0,Math.min(b.y+b.h,c.y+c.h)-Math.max(b.y,c.y))).toBe(0);
      }
      expect(boxes.map(b=>b.size)).toEqual(count===1?['full']:count===2?['half','half']:count===3?['half','quarter','quarter']:Array(4).fill('quarter'));
      if(count===4){await expect(page.locator('.forecast').first()).toBeHidden();await expect(page.locator('.temperature').first()).toBeVisible();}
    }
    await page.screenshot({path:`test-results/display-${viewport.width}.png`});
  });
}
test('oversized retained scene never displays more than four components and keeps its focus',async({page})=>{
  await page.goto('/');await update(page,6,5);await expect(page.locator('.view-panel')).toHaveCount(4);await expect(page.getByRole('heading',{name:'City 5'})).toBeVisible();
});
test('resizing variants preserves mounted controls and live data identity',async({page})=>{
  await page.goto('/');await update(page,1);
  await page.locator('.weather-view').evaluate(node=>{(window as any).__retainedWeather=node;});
  await update(page,2);
  expect(await page.locator('.weather-view').first().evaluate(node=>node===(window as any).__retainedWeather)).toBe(true);
  await update(page,4);expect(await page.locator('.weather-view').first().evaluate(node=>node===(window as any).__retainedWeather)).toBe(true);
});
