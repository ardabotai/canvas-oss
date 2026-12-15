import { post } from './bridge';

/** Inform the native PTT arbiter; this never grants capabilities or intercepts keystrokes. */
export function installEditingFocus() {
  let previous: boolean | undefined;
  const update = () => {
    let active=document.activeElement;
    while(active?.shadowRoot?.activeElement)active=active.shadowRoot.activeElement;
    const editing=active instanceof HTMLElement&&(active.matches('input,textarea,select')||active.isContentEditable);
    if(editing!==previous){previous=editing;post({type:'input.focus',payload:{editing}});}
  };
  const schedule=()=>queueMicrotask(update);
  document.addEventListener('focusin',schedule);
  document.addEventListener('focusout',schedule);
  // Removing a focused generated input does not consistently dispatch blur in WebKit.
  const observer=new MutationObserver(schedule);
  observer.observe(document.documentElement,{childList:true,subtree:true});
  update();
  return()=>{document.removeEventListener('focusin',schedule);document.removeEventListener('focusout',schedule);observer.disconnect();};
}
