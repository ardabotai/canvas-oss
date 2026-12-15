// Injected ONLY into the copied synthetic native fixture by run-native.sh.
// No coordinates, page text, identities, credentials or network contents are recorded.
export const nativePerformanceScript = String.raw`
(() => {
 const interval=[], latency=[]; let moves=0,writes=0,lastMove=0,lastFrame=0,previousActive=false,moving=false,overflow=0;
 const push=(a,v)=>{if(a.length<2000)a.push(v);else overflow++};
 const viewport=document.querySelector('#view'),screen=document.querySelector('#screen');
 const output=document.createElement('output');output.id='gesture-timing';output.style.cssText='position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);pointer-events:none';document.body.append(output);
 const percentile=(a,p)=>{const b=[...a].sort((x,y)=>x-y);return b.length?Math.round(b[Math.ceil(p*b.length)-1]*100)/100:null};
 const report=()=>{output.textContent='Gesture timing '+JSON.stringify({moves,writes,frameSamples:interval.length,frameP50Ms:percentile(interval,.5),frameP95Ms:percentile(interval,.95),frameMaxMs:interval.length?Math.max(...interval):null,framesOver25Ms:interval.filter(x=>x>25).length,inputToStyleSamples:latency.length,inputToStyleP50Ms:percentile(latency,.5),inputToStyleP95Ms:percentile(latency,.95),overflow});};
 viewport.addEventListener('touchstart',()=>{moving=true;lastMove=0},{capture:true});
 viewport.addEventListener('touchmove',()=>{moves++;lastMove=performance.now()},{capture:true});
 viewport.addEventListener('touchend',e=>{if(!e.touches.length){moving=false;setTimeout(report,250)}},{capture:true});
 viewport.addEventListener('touchcancel',()=>{moving=false;setTimeout(report,250)},{capture:true});
 new MutationObserver(records=>{if(moving&&lastMove){writes+=records.length;push(latency,performance.now()-lastMove)}}).observe(screen,{attributes:true,attributeFilter:['style']});
 function frame(t){if(moving&&previousActive)push(interval,t-lastFrame);lastFrame=t;previousActive=moving;requestAnimationFrame(frame)}
 requestAnimationFrame(frame); report();
})();
`;
