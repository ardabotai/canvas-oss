import * as React from 'react';
import * as JSX from 'react/jsx-runtime';

// Renderer compatibility v1. Stored source, line offsets and rollback history stay
// unchanged. Only unambiguous legacy click-only gesture claims are adapted.
export function supportsTapCompatibility(source:string):boolean {
  return source.includes('data-nova-gesture') && !/on(?:Pointer|Touch|Mouse(?:Down|Move|Up))|addEventListener|useImperativeHandle/.test(source);
}
export function compatibleTapProps(type:unknown,props:any):any {
  if(typeof type!=='string'||!props||props['data-nova-gesture']!=='true'||typeof props.onClick!=='function')return props;
  if(Object.keys(props).some(key=>/^on(?:Pointer|Touch|Mouse(?:Down|Move|Up))/.test(key)))return props;
  return {...props,'data-nova-gesture':'tap'};
}
const createElement=((type:any,props:any,...children:any[])=>React.createElement(type,compatibleTapProps(type,props),...children)) as typeof React.createElement;
export const compatibleReact={...React,createElement,default:{...React,createElement}};
export const compatibleJSX={...JSX,
  jsx:((type:any,props:any,key:any)=>JSX.jsx(type,compatibleTapProps(type,props),key)) as typeof JSX.jsx,
  jsxs:((type:any,props:any,key:any)=>JSX.jsxs(type,compatibleTapProps(type,props),key)) as typeof JSX.jsxs,
};
