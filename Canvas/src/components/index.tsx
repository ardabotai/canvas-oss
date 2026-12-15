import {novaCubePixels} from "./cube";
import React, {useId, useState, type CSSProperties, type ReactNode} from 'react';
import './library.css';

type Surface = {children?:ReactNode;style?:CSSProperties;className?:string};
const classes=(name:string,extra?:string)=>`nova-${name}${extra?' '+extra:''}`;
/** Root only. Physical safe-area padding is applied exactly once by the host. */
export function Screen({children,style,className,background}:Surface & {background?:string}) {
  return <main className={classes('screen',className)} style={{display:'flex',flexDirection:'column',background,...style}}>{children}</main>;
}
export function Stack({children,style,className,gap=16,direction='column',align='stretch',justify='start',fill=false}:Surface & {gap?:number;direction?:'row'|'column';align?:'start'|'center'|'end'|'stretch';justify?:'start'|'center'|'end'|'space-between';fill?:boolean}) {
  return <div className={classes('stack',className)} style={{display:'flex',flexDirection:direction,gap,alignItems:align,justifyContent:justify,flex:fill?'1 1 0':undefined,...style}}>{children}</div>;
}
export function Grid({children,style,className,columns=2,gap=12}:Surface & {columns?:1|2|3|4;gap?:number}) {
  return <div className={classes('grid',className)} style={{gridTemplateColumns:`repeat(${Math.max(1,Math.min(4,columns))},minmax(0,1fr))`,gap,...style}}>{children}</div>;
}
export function GlassPanel({children,style,className}:Surface) { return <section className={classes('glass',className)} style={style}>{children}</section>; }
export function Heading({title,subtitle,eyebrow}: {title:string;subtitle?:string;eyebrow?:string}) {
  return <header className="nova-heading">{eyebrow&&<small>{eyebrow}</small>}<h1>{title}</h1>{subtitle&&<p>{subtitle}</p>}</header>;
}
export function Metric({label,value,unit,detail,tone='neutral'}:{label:string;value:string|number;unit?:string;detail?:string;tone?:'neutral'|'positive'|'negative'}) {
  return <div className={`nova-metric nova-tone-${tone}`}><span className="nova-label">{label}</span><div><strong>{value}</strong>{unit&&<span className="nova-unit">{unit}</span>}</div>{detail&&<small>{detail}</small>}</div>;
}
/** Await native persistence; rejected actions stay visibly retryable. No new privileges. */
export function Button({children,onPress,onClick,disabled=false,variant='glass',style,className,label}:{children:ReactNode;onPress?:()=>void|Promise<unknown>;onClick?:()=>void|Promise<unknown>;disabled?:boolean;variant?:'glass'|'primary'|'destructive'|'outline'|'ghost'|'secondary';label?:string;style?:CSSProperties;className?:string}) {
  const [pending,setPending]=useState(false),[error,setError]=useState('');
  const press=onPress??onClick;
  const run=async()=>{if(!press||pending||disabled)return;setPending(true);setError('');try{await press();}catch(reason){setError(reason instanceof Error?reason.message:'This action could not finish. Try again.');}finally{setPending(false);}};
  return <div className="nova-button-wrap"><button type="button" className={classes(`button nova-button-${variant}`,className)} style={style} disabled={disabled||pending} aria-label={label} aria-busy={pending} onClick={()=>void run()}>{children}</button>{error&&<span className="nova-action-error" role="alert">{error}</span>}</div>;
}
export function SegmentedControl({label,options,value,onChange,disabled=false}:{label:string;options:{value:string;label:string}[];value:string;onChange:(value:string)=>void;disabled?:boolean}) {
  return <div className="nova-segments" role="group" aria-label={label}>{options.map(option=><button key={option.value} type="button" aria-pressed={option.value===value} disabled={disabled} onClick={()=>onChange(option.value)}>{option.label}</button>)}</div>;
}
export function Slider({label,value,min=0,max=100,step=1,onChange,disabled=false}:{label:string;value:number;min?:number;max?:number;step?:number;onChange:(value:number)=>void;disabled?:boolean}) {
  const id=useId();
  return <label className="nova-slider" htmlFor={id}><span>{label}<output>{value}</output></span><input id={id} type="range" min={min} max={max} step={step} value={value} disabled={disabled} onChange={event=>onChange(event.currentTarget.valueAsNumber)}/></label>;
}
export function ProgressRing({value,max=100,label,detail}:{value:number;max?:number;label:string;detail?:string}) {
  const limit=Number.isFinite(max)&&max>0?max:100;
  const progress=Number.isFinite(value)?Math.min(1,Math.max(0,value/limit)):0;
  return <div className="nova-progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={progress*limit}><svg viewBox="0 0 160 160" aria-hidden="true"><circle cx="80" cy="80" r="70" className="nova-progress-track"/><circle cx="80" cy="80" r="70" className="nova-progress-fill" pathLength="100" strokeDasharray={`${progress*100} 100`}/></svg><div><strong>{label}</strong>{detail&&<small>{detail}</small>}</div></div>;
}
export function EmptyState({title,detail,children}:{title:string;detail?:string;children?:ReactNode}) { return <section className="nova-empty"><h2>{title}</h2>{detail&&<p>{detail}</p>}{children}</section>; }
export const Empty = EmptyState;
export function Status({children,tone='neutral'}:{children:ReactNode;tone?:'neutral'|'positive'|'negative'}) { return <p className={`nova-status nova-tone-${tone}`} role="status">{children}</p>; }
export function LoadingState({label='Loading…'}:{label?:string}) { return <div className="nova-loading" role="status"><svg className="nova-pixel-cube" viewBox="0 0 15 15" aria-hidden="true">{novaCubePixels.map(([x,y,phase],i)=><rect key={i} x={x} y={y} width=".8" height=".8" fill={phase%24<7?"#fff":"#616161"} style={{animationDelay:`-${phase*.16}s`}}/>)}</svg>{label}</div>; }
export * from './kit';
