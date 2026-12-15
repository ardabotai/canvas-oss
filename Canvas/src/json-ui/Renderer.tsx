import React,{createContext,useContext,useEffect,useMemo,useRef,useState} from 'react';
import {createStateStore,type StateStore,type Spec} from '@json-render/core';
import {defineRegistry,JSONUIProvider,Renderer} from '@json-render/react';
import {shadcnComponents} from '@json-render/shadcn';
import {componentNames,jsonUICatalog} from './catalog';
import {safePath} from './policy';
import type {JSONObject} from '../contracts';
import {isJSONObject} from '../bridge';
const HostContext=createContext({saving:false,error:''});
const components:any=Object.fromEntries(componentNames.map(name=>[name,shadcnComponents[name]]));
components.Screen=({props,children}:any)=>{
  const host=useContext(HostContext);
  return <main className={`nova-json-screen tone-${props.tone??'graphite'}`} data-renderer="json-render-shadcn"><fieldset disabled={host.saving} className="nova-json-content">{children}</fieldset><p className="nova-json-status" role="status">{host.saving?'Saving…':host.error}</p></main>;
};
components.Metric=({props}:any)=><div className="nova-json-metric"><span>{props.label}</span><strong>{props.value??'—'} <small>{props.unit}</small></strong></div>;
const {registry}=defineRegistry(jsonUICatalog,{components,actions:{'draft.set':async()=>{throw Error('Native handler required');},'state.save':async()=>{throw Error('Native handler required');},'params.set':async()=>{throw Error('Native handler required');}}});
type Props={spec:Spec;params:JSONObject;data:unknown;state:JSONObject;actions:{setState:(v:JSONObject)=>Promise<void>;setParams:(v:JSONObject)=>void}};
export function GeneratedJSONUI({spec,params,data,state,actions}:Props){
  const [host,setHost]=useState({saving:false,error:''});
  const saving=useRef(false);
  const store=useMemo(()=>createStateStore({params,data,state,draft:structuredClone(state),status:{saving:false,error:''}}),[]);
  // Bindings can only modify ephemeral draft state. Native snapshots are read-only.
  const guardedStore=useMemo<StateStore>(()=>({...store,set:(path,value)=>{if(!saving.current&&safePath(path,true))store.set(path,value);},update:updates=>{for(const [path,value] of Object.entries(updates))if(!saving.current&&safePath(path,true))store.set(path,value);}}),[store]);
  useEffect(()=>{store.update({'/params':params,'/data':data,'/state':state});},[store,params,data,state]);
  const handlers={
    'draft.set':({path,value}:Record<string,unknown>)=>{if(safePath(path,true))guardedStore.set(path,value);},
    'state.save':async()=>{
      if(saving.current)return;
      const draft=structuredClone(store.get('/draft'));
      if(!isJSONObject(draft))return;
      saving.current=true;setHost({saving:true,error:''});store.set('/status',{saving:true,error:''});
      try{await actions.setState(draft);setHost({saving:false,error:''});store.set('/status',{saving:false,error:''});}
      catch(error){const message=error instanceof Error?error.message:'Could not save. Try again.';setHost({saving:false,error:message});store.set('/status',{saving:false,error:message});}
      finally{saving.current=false;}
    },
    'params.set':({values}:Record<string,unknown>)=>{if(!isJSONObject(values))return;try{actions.setParams(values);}catch(error){setHost({saving:false,error:error instanceof Error?error.message:'Could not update.'});}},
  };
  return <HostContext.Provider value={host}><JSONUIProvider registry={registry} store={guardedStore} handlers={handlers}><Renderer spec={spec} registry={registry}/></JSONUIProvider></HostContext.Provider>;
}
