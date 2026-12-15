import {post} from './bridge';

// Canvas artwork is background unless explicitly marked data-nova-gesture.
// Recognize only gestures that begin on noninteractive component background.
// No preventDefault/stopPropagation: component controls retain the entire touch stream.
export function installPhoneNavigation(isPhone: () => boolean) {
  let start: {id:number;x:number;y:number;time:number}|undefined;
  const owned = 'button,a,input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="slider"],[role="spinbutton"],[role="textbox"],[data-nova-gesture]:not([data-nova-gesture="tap"]),[data-nova-horizontal]';
  document.addEventListener('pointerdown', event => {
    if (!event.isPrimary || !isPhone() || !(event.target instanceof Element) || event.target.closest(owned)) { start=undefined; return; }
    start={id:event.pointerId,x:event.clientX,y:event.clientY,time:event.timeStamp};
  }, {capture:true,passive:true});
  document.addEventListener('pointercancel',()=>{start=undefined;},{capture:true,passive:true});
  document.addEventListener('pointerup',event=>{
    const origin=start; start=undefined;
    if(!origin||origin.id!==event.pointerId||!isPhone()||event.timeStamp-origin.time>1200)return;
    const x=event.clientX-origin.x,y=event.clientY-origin.y;
    if(Math.abs(x)>=70&&Math.abs(x)>Math.abs(y)*1.5)post({type:'input.navigation',payload:{action:x<0?'next':'previous'}});
    else if(y<=-80&&Math.abs(y)>Math.abs(x)*1.5)post({type:'input.navigation',payload:{action:'conversation'}});
    else if(y>=80&&Math.abs(y)>Math.abs(x)*1.5)post({type:'input.navigation',payload:{action:'overview'}});
  },{capture:true,passive:true});
}
