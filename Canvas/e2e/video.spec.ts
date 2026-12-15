import {test,expect} from '@playwright/test';
const candidate={id:'video-a',title:'Ocean life',kind:'video',provider:'youtube',canonicalURL:'https://www.youtube.com/watch?v=abcdefghijk',observedAt:1789800000,pageRevision:1,aliases:[]};
const media={provider:'youtube',sessionID:'session-a',instanceID:'video-view',commandRevision:7,pageRevision:1,phase:'playing',desiredPlayback:'playing',observedPlayback:'playing',currentCandidate:candidate,candidates:[candidate],queue:[candidate],guide:[],volume:0.6,muted:false,authState:'unknown',isVisible:true};
test('video controls carry native session authority and the sidebar never owns playback',async({page})=>{
 await page.addInitScript(()=>{(window as any).__messages=[];(window as any).webkit={messageHandlers:{lens:{postMessage:(m:unknown)=>(window as any).__messages.push(m)}}};});
 await page.goto('/');await page.waitForFunction(()=>!!window.lensNext);
 await page.evaluate(media=>window.lensNext.update?.({scene:{id:'video',revision:1,layout:'focus',preview:false,focusedInstanceID:'video-view',instances:[{id:'video-view',definitionID:'youtube',definitionVersion:1,title:'YouTube',params:{},data:{status:'ready',value:{},sources:[]}}]},catalog:[{id:'youtube',version:1,title:'YouTube',description:'Native video',examples:[],paramsSchema:{},dataAdapters:[],actions:[],renderer:'video'}],media} as any),media);
 await expect(page.getByRole('heading',{name:'Ocean life'})).toBeVisible();
 await page.setViewportSize({width:2560,height:1440});
 const panel=await page.getByRole('complementary',{name:'Video controls'}).boundingBox();
 expect(panel?.x).toBeCloseTo(2160,0);expect(panel?.width).toBeCloseTo(400,0);expect(panel?.height).toBe(1440);
 await page.getByRole('button',{name:'Pause',exact:true}).click();
 expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'media.request',payload:{intent:{provider:'youtube',action:'pause'},sessionID:'session-a',commandRevision:7}});
 await page.getByRole('button',{name:'Account & sign in'}).click();
 expect(await page.evaluate(()=>(window as any).__messages)).toContainEqual({type:'media.connect',payload:{provider:'youtube'}});
 await expect(page.locator('video,iframe')).toHaveCount(0);
 expect(await page.evaluate(()=>(window as any).__messages.some((m:any)=>m.type==='render.receipt'&&m.payload.instanceID==='video-view'))).toBe(false);
});
