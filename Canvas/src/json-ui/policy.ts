import type { Spec } from '@json-render/core';
import { definitionsByName, jsonUICatalog } from './catalog';
const object = (value:unknown): value is Record<string,any> => !!value && typeof value==='object' && !Array.isArray(value);
const safeKey = (key:string) => !['__proto__','constructor','prototype'].includes(key);
export function safePath(path:unknown, writable=false): path is string {
  return typeof path==='string' && path.length<=240 && /^\/(data|params|state|draft|status)(\/[^/~]+)*$/.test(path) &&
    path.split('/').every(safeKey) && (!writable || path.startsWith('/draft/'));
}
export function validateJSONUI(raw:unknown): Spec {
  if(!object(raw)||Object.keys(raw).some(k=>!['root','elements'].includes(k))||typeof raw.root!=='string'||!object(raw.elements))throw Error('Invalid JSON UI spec.');
  const entries=Object.entries(raw.elements);
  if(!entries.length||entries.length>96||raw.elements[raw.root]?.type!=='Screen')throw Error('JSON UI requires one Screen and at most 96 elements.');
  function values(value:unknown,depth=0):void {
    if(depth>16)throw Error('UI value is too deeply nested.');
    if(Array.isArray(value)){if(value.length>64)throw Error('UI list is too long.');value.forEach(v=>values(v,depth+1));return;}
    if(!object(value))return;
    for(const [key,child] of Object.entries(value)) {
      if(!safeKey(key))throw Error('Invalid UI key.');
      if(key.startsWith('$')) {
        if(!['$state','$bindState'].includes(key)||Object.keys(value).length!==1||!safePath(child,key==='$bindState'))throw Error('Unsupported UI expression.');
      } else values(child,depth+1);
    }
  }
  for(const [id,node] of entries) {
    if(!/^[\w-]{1,80}$/.test(id)||!object(node)||Object.keys(node).some(k=>!['type','props','children','on','visible'].includes(k)))throw Error('Invalid UI element.');
    const def=definitionsByName[node.type as keyof typeof definitionsByName];
    if(!Object.hasOwn(definitionsByName,node.type)||!def||!object(node.props)||node.type==='Screen'&&id!==raw.root)throw Error('Unknown UI component.');
    if(Object.keys(node.props).some(key=>!Object.hasOwn(def.props.shape,key)))throw Error("Unknown UI prop.");
    values(node.props);
    for(const [key,schema] of Object.entries(def.props.shape)) {
      const value=node.props[key];
      if(object(value) && ('$state' in value || '$bindState' in value))continue;
      if(!(schema as {safeParse:(v:unknown)=>{success:boolean}}).safeParse(value).success)throw Error('Invalid UI prop value.');
    }
    if(node.children?.length&&!('slots' in def && def.slots?.includes('default')))throw Error('Component cannot contain children.');
    if(node.visible!==undefined){if(typeof node.visible!=='boolean'&&!(object(node.visible)&&safePath(node.visible.$state)&&Object.keys(node.visible).length===1))throw Error('Invalid visibility.');}
    if(node.children!==undefined&&(!Array.isArray(node.children)||node.children.length>32||node.children.some((child:unknown)=>typeof child!=='string'||!raw.elements[child])))throw Error('Invalid UI children.');
    if(node.on!==undefined) {
      if(!object(node.on))throw Error('Invalid UI events.');
      for(const [event,binding] of Object.entries(node.on)) {
        if(!('events' in def && (def.events as string[]).includes(event))||!object(binding)||Object.keys(binding).some(k=>!['action','params'].includes(k))||!['draft.set','state.save','params.set'].includes(binding.action)||!object(binding.params))throw Error('Unavailable UI action.');
        values(binding.params);
        if(binding.action==='draft.set'&&(!safePath(binding.params.path,true)||Object.keys(binding.params).some(k=>!['path','value'].includes(k))))throw Error('Only draft state can be changed locally.');
        if(binding.action==='state.save'&&Object.keys(binding.params).length)throw Error('Save uses the current draft.');
        if(binding.action==='params.set'&&(Object.keys(binding.params).length!==1||!object(binding.params.values)))throw Error('Invalid parameter update.');
      }
    }
  }
  const nodes=raw.elements;
  const seen=new Set<string>();
  function visit(id:string,depth:number){if(depth>12||seen.has(id))throw Error('UI graph must be a bounded tree.');seen.add(id);for(const child of nodes[id].children??[])visit(child,depth+1);}
  visit(raw.root,0);if(seen.size!==entries.length)throw Error('UI contains unreachable elements.');
  const normalized={...raw,elements:Object.fromEntries(entries.map(([id,node])=>[id,{...node,children:node.children??[]}]))};
  const result=jsonUICatalog.validate(normalized);
  if(!result.success)throw Error('UI props do not match the bundled component catalog.');
  return normalized as unknown as Spec;
}
