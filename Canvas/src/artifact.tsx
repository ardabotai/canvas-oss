import {compatibleReact,compatibleJSX,supportsTapCompatibility} from './artifactCompatibility';
import { installPhoneNavigation } from './phoneNavigation';
import React, { Component } from 'react';
import * as ReactModule from 'react';
import * as JSXRuntime from 'react/jsx-runtime';
import * as ReactDOMClient from 'react-dom/client';
import { flushSync } from 'react-dom';
import * as d3 from 'd3';
import * as three from 'three';
import * as baseComponents from './components';
import * as esbuild from 'esbuild-wasm';
import type { ArtifactPayload, GeneratedArtifact, JSONObject } from './contracts';
import { actionPayload, isJSONObject, post } from './bridge';
import { permittedImport, validateArtifact } from './artifactValidation';
import { installEditingFocus } from './editingFocus';
import './json-ui/generated.css';
import './artifact.css';
import './json-ui/style.css';
import {GeneratedJSONUI} from './json-ui/Renderer';
import {validateJSONUI} from './json-ui/policy';
import { applyPhoneSafeArea } from './phoneViewport';

const modules: Record<string, Record<string, any>> = {'react':ReactModule,'react/jsx-runtime':JSXRuntime,'react-dom/client':ReactDOMClient,'@nova/components':baseComponents,'nova-compatible-react':compatibleReact,'nova-compatible-jsx':compatibleJSX,d3,three};
Object.defineProperty(window,'__lensModules',{value:Object.freeze(modules),writable:false,configurable:false});
let initialized: Promise<void> | undefined;
let latest = 0;
let active: ArtifactPayload | undefined;
let renderRoot: ReactDOMClient.Root | undefined;
let renderedSource: string | undefined;
let renderedID: string | undefined;
let renderedComponent: React.ComponentType<any> | undefined;
let renderToken = 0;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let failed = false;
let stateRevision = 0;
let stateValue: JSONObject = {};
const pendingState = new Map<string,{resolve:()=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
function rejectPendingState() {
  for(const pending of pendingState.values()){clearTimeout(pending.timer);pending.reject(new Error('This component was closed.'));}
  pendingState.clear();
}
const mount = document.getElementById('root')!;
const ready = () => initialized ??= (async()=>{
  // A bundled WASM compiler is the only network-like request this surface makes.
  const response = await fetch('./assets/esbuild.wasm');
  if (!response.ok) throw new Error('The bundled compiler could not be loaded.');
  const wasmModule = await WebAssembly.compile(await response.arrayBuffer());
  await esbuild.initialize({wasmModule,worker:false});
})();

async function compile(artifact:GeneratedArtifact):Promise<React.ComponentType<any>> {
  if(artifact.format==='json-render') {
    const spec=validateJSONUI(JSON.parse(artifact.source));
    return props=><GeneratedJSONUI {...props} spec={spec}/>;
  }
  await ready();
  // chrome90: Chromecast Ultra's CAF browser. safari18 emits syntax Ultra cannot parse.
  const result = await esbuild.build({stdin:{contents:artifact.source,loader:'tsx',sourcefile:'artifact.tsx',resolveDir:'/'},bundle:true,write:false,format:'iife',globalName:'__lensCompiled',target:'chrome90',jsx:'automatic',logLevel:'silent',plugins:[{
    name:'lens-bundled-imports',setup(build){
      build.onResolve({filter:/.*/},args=>permittedImport(args.path)?{path:args.path,namespace:'lens-bundled'}:{errors:[{text:`Import is not available: ${args.path}. Use react, react-dom/client, @nova/components, d3, or three.`}]});
      build.onLoad({filter:/.*/,namespace:'lens-bundled'},args=>{
        const key=supportsTapCompatibility(artifact.source) ? (args.path==='react'?'nova-compatible-react':args.path==='react/jsx-runtime'?'nova-compatible-jsx':args.path) : args.path;
        const module=modules[key];
        const names=Object.keys(module).filter(name=>name!=='default'&&/^[A-Za-z_$][\w$]*$/.test(name));
        // Export aliases avoid shadowing browser globals (D3 has a named `window` export).
        return {contents:`const module=globalThis.__lensModules[${JSON.stringify(key)}]; export default module.default ?? module; ${names.map((name,index)=>`const _lens_export_${index}=module[${JSON.stringify(name)}]; export {_lens_export_${index} as ${name}};`).join('\n')}`,loader:'js'};
      });
    }
  }]});
  if (result.warnings.length) throw new Error(result.warnings.map(warning=>warning.text).join('; '));
  const output=result.outputFiles?.[0]?.text;
  if(!output)throw new Error('The compiler returned no module.');
  const blobURL=URL.createObjectURL(new Blob([output],{type:'text/javascript'}));
  try {
    await new Promise<void>((resolve,reject)=>{const script=document.createElement('script');script.src=blobURL;script.onload=()=>{script.remove();resolve();};script.onerror=()=>{script.remove();reject(new Error('The compiled canvas could not load.'));};document.head.appendChild(script);});
    const compiled=(window as any).__lensCompiled;
    (window as any).__lensCompiled=undefined;
    if(typeof compiled?.default!=='function' && typeof compiled?.default!=='object')throw new Error('Export a React component as default.');
    return compiled.default;
  } finally { URL.revokeObjectURL(blobURL); }
}
function reportError(error:unknown,payload=active) {
  if(!payload||failed)return;failed=true;
  const message=error instanceof Error?error.message:String(error);
  post({type:'render.receipt',payload:{sceneRevision:payload.sceneRevision,instanceID:payload.instanceID,artifactID:payload.artifact.id,status:'error',message:message.slice(0,1000)}});
  mount.classList.add('artifact-failed');
}
class ArtifactBoundary extends Component<{children:React.ReactNode},{error:boolean}> {
  state={error:false};
  static getDerivedStateFromError(){return {error:true};}
  componentDidCatch(error:Error){reportError(error);}
  render(){return this.state.error?<div className="artifact-error">This canvas couldn’t finish rendering.</div>:this.props.children;}
}
const frame = ()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
function createActions(payload:ArtifactPayload,validation:boolean) {
  const request=(name:string,parameters:JSONObject={})=>{
    if(latest!==payload.sceneRevision)throw new Error('This canvas has been superseded.');
    const message=actionPayload({id:payload.instanceID,definitionVersion:payload.artifact.definition.version},payload.artifact.definition,name,parameters);
    if(!validation)post({type:'action.request',payload:message});
  };
  const setState=(value:JSONObject):Promise<void>=>{
    if(validation)return Promise.resolve();
    if(active?.sceneRevision!==payload.sceneRevision||active?.instanceID!==payload.instanceID||failed)return Promise.reject(new Error('This component is no longer active.'));
    if(!payload.artifact.stateSchema||!isJSONObject(value))return Promise.reject(new Error('Invalid component state.'));
    if(pendingState.size)return Promise.reject(new Error('Wait for the previous edit to save.'));
    const requestID=Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16)).join('-');
    return new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>{pendingState.delete(requestID);reject(new Error('The edit could not be saved. Please retry.'));},5000);
      pendingState.set(requestID,{resolve,reject,timer});
      post({type:'state.update',payload:{requestID,instanceID:payload.instanceID,artifactID:payload.artifact.id,definitionVersion:payload.artifact.definition.version,sceneRevision:payload.sceneRevision,expectedRevision:stateRevision,value}});
    });
  };
  return Object.freeze({setState,setParams:(parameters:JSONObject)=>request('set_params',parameters),request});
}
function usefulPaint(validation=false) {
  const visible=(element:Element)=>{
    const rect=element.getBoundingClientRect();if(rect.width<=0||rect.height<=0)return false;
    for(let parent:Element|null=element;parent;parent=parent.parentElement){
      const style=getComputedStyle(parent);
      if(style.display==='none'||Number(style.opacity)===0||(!validation&&style.visibility!=='visible'))return false;
    }
    return true;
  };
  if([...mount.querySelectorAll('svg,canvas,img,video')].some(visible))return true;
  const walker=document.createTreeWalker(mount,NodeFilter.SHOW_TEXT);
  while(walker.nextNode()){const node=walker.currentNode;if(node.textContent?.trim()&&node.parentElement&&visible(node.parentElement))return true;}
  return false;
}
function validatePhoneLayout(payload:ArtifactPayload) {
  if(payload.presentation!=='phone')return;
  const surface=[...mount.children].find(element=>element instanceof HTMLElement&&getComputedStyle(element).display!=='none');
  const bounds=surface?.getBoundingClientRect();
  if(!bounds||Math.abs(bounds.x)>2||Math.abs(bounds.y)>2||Math.abs(bounds.width-innerWidth)>2||Math.abs(bounds.height-innerHeight)>2) {
    throw new Error('This component does not fill the iPhone screen. Use one edge-to-edge root with no fixed size, scaling or outer card.');
  }
  for(const element of [mount,...mount.querySelectorAll('*')]) {
    if(!(element instanceof HTMLElement)||!element.clientHeight)continue;
    const style=getComputedStyle(element);
    if(style.display==='none')continue;
    const scrolls=/(auto|scroll)/.test(style.overflowY+' '+style.overflowX);
    if((element===mount||scrolls)&&(element.scrollHeight>element.clientHeight+2||element.scrollWidth>element.clientWidth+2)) {
      throw new Error('This component does not fit the iPhone screen. Revise it to use a responsive full-screen layout with tabs or pages instead of scrolling.');
    }
  }
}
async function renderArtifact(payload:ArtifactPayload) {
  if(payload.sceneRevision<latest)return;
  if(active?.instanceID!==payload.instanceID)rejectPendingState();
  latest=payload.sceneRevision;active=payload;failed=false;
  document.documentElement.classList.toggle('phone-artifact',payload.presentation==='phone');
  applyPhoneSafeArea(payload.presentation==='phone'?payload.safeArea:undefined);
  stateRevision=payload.state?.revision??0;stateValue=payload.state?.value??payload.artifact.initialState??{};
  const token=++renderToken;
  clearInterval(heartbeat);
  const revision=payload.sceneRevision;
  mount.classList.remove('artifact-failed');
  try {
    validateArtifact(payload.artifact);
    const reuse=renderedID===payload.artifact.id&&renderedSource===payload.artifact.source&&renderedComponent&&renderRoot;
    const Comp=reuse?renderedComponent!:await compile(payload.artifact);
    if(latest!==revision||token!==renderToken)return;
    if(!reuse){renderRoot?.unmount();renderRoot=undefined;mount.replaceChildren();}
    // Validate representative parameters with effectful bridge calls disabled before a useful-paint receipt.
    for(const params of reuse?[]:payload.artifact.examples){
      if(latest!==revision||token!==renderToken)return;
      mount.style.visibility='hidden';
      const root=ReactDOMClient.createRoot(mount);renderRoot=root;
      flushSync(()=>root.render(<ArtifactBoundary><Comp params={structuredClone(params)} data={structuredClone(payload.data??{})} state={structuredClone(stateValue)} active={payload.active!==false} actions={createActions(payload,true)}/></ArtifactBoundary>));
      await frame();
      if(failed)return;
      if(!usefulPaint(true))throw new Error('An example rendered an empty canvas.');
      validatePhoneLayout(payload);
      root.unmount();renderRoot=undefined;
    }
    if(latest!==revision||token!==renderToken)return;
    mount.style.visibility='visible';
    const root=renderRoot??ReactDOMClient.createRoot(mount);renderRoot=root;
    flushSync(()=>root.render(<ArtifactBoundary><Comp params={structuredClone(payload.params??payload.artifact.initialParams)} data={structuredClone(payload.data??{})} state={structuredClone(stateValue)} active={payload.active!==false} actions={createActions(payload,false)}/></ArtifactBoundary>));
    await frame();
    if(latest!==revision||token!==renderToken||failed)return;
    if(!usefulPaint())throw new Error('The artifact rendered no visible content.');
    validatePhoneLayout(payload);
    post({type:'render.receipt',payload:{sceneRevision:payload.sceneRevision,instanceID:payload.instanceID,artifactID:payload.artifact.id,status:'paint',renderedText:mount.innerText.slice(0,2000)}});
    renderedID=payload.artifact.id;renderedSource=payload.artifact.source;renderedComponent=Comp;
    heartbeat=setInterval(()=>{if(latest===revision&&!failed)post({type:'render.heartbeat',payload:{sceneRevision:revision,instanceID:payload.instanceID,artifactID:payload.artifact.id}});},1000);
  } catch(error) { if(latest===revision){mount.style.visibility='visible';reportError(error,payload);} }
}
window.addEventListener('error',event=>reportError(event.error??event.message));
window.addEventListener('unhandledrejection',event=>reportError(event.reason));
window.lensNext={
  artifact:payload=>{void renderArtifact(payload);},
  stateAck:ack=>{
    const pending=pendingState.get(ack.requestID);if(!pending)return;
    pendingState.delete(ack.requestID);clearTimeout(pending.timer);
    if(ack.error){pending.reject(new Error(ack.error));return;}
    if(!Number.isInteger(ack.revision)||!isJSONObject(ack.value)){pending.reject(new Error('Invalid state acknowledgement.'));return;}
    stateRevision=ack.revision!;stateValue=ack.value;
    if(active)void renderArtifact({...active,state:{revision:stateRevision,value:stateValue}});
    pending.resolve();
  },
  visibility:visible=>{if(!visible){rejectPendingState();clearInterval(heartbeat);renderToken++;renderRoot?.unmount();renderRoot=undefined;}else if(active)void renderArtifact(active);}
};
installEditingFocus();
installPhoneNavigation(()=>document.documentElement.hasAttribute('data-phone-safe-area'));
post({type:'ready',payload:{surface:'artifact'}});
