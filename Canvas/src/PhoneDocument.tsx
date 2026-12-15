import React, { useLayoutEffect, useRef, useState } from 'react';

/** Long documents turn pages inside the component; the component itself never scrolls. */
export function PhoneDocument({children}:{children:React.ReactNode}) {
  const viewport=useRef<HTMLDivElement>(null),flow=useRef<HTMLDivElement>(null);
  const [page,setPage]=useState(0),[metrics,setMetrics]=useState({width:0,count:1});
  useLayoutEffect(()=>{
    const measure=()=>{
      if(!viewport.current||!flow.current)return;
      const width=viewport.current.clientWidth;
      if(!width)return;
      const count=Math.max(1,Math.round(flow.current.scrollWidth/width));
      setMetrics(previous=>previous.width===width&&previous.count===count?previous:{width,count});
      setPage(previous=>Math.min(previous,count-1));
    };
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(viewport.current!);observer.observe(flow.current!);
    return()=>observer.disconnect();
  },[children]);
  return <div className="phone-document">
    <div className="phone-document-viewport" ref={viewport}>
      <div className="phone-document-flow" ref={flow} style={{transform:`translateX(-${page*metrics.width}px)`}}>{children}</div>
    </div>
    <nav className="phone-document-pages" aria-label="Content pages">
      <button disabled={page===0} onClick={()=>setPage(page-1)}>Previous page</button>
      <span aria-live="polite">{page+1} / {metrics.count}</span>
      <button disabled={page+1>=metrics.count} onClick={()=>setPage(page+1)}>Next page</button>
    </nav>
  </div>;
}
