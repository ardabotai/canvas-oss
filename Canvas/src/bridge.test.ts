import { describe,it,expect } from 'vitest';
import { actionPayload,isJSONObject,safeURL,visibleInstances } from './bridge';
import { initialState,applyUpdate } from './state';
import { permittedImport,validateArtifact } from './artifactValidation';
import type { GeneratedArtifact,ViewDefinition,ViewInstance } from './contracts';
const definition:ViewDefinition={id:'diagram',version:2,title:'Diagram',description:'A diagram',examples:[],paramsSchema:{},dataAdapters:[],actions:['set_params'],renderer:'generated'};
const view:ViewInstance={id:'one',definitionID:'diagram',definitionVersion:2,title:'Diagram',params:{},data:{status:'ready',value:{},sources:[]}};
const artifact:GeneratedArtifact={id:'artifact-one',definition,source:'export default () => <p>Hello</p>',initialParams:{},examples:[{speed:2}],sources:[]};
describe('native boundary',()=>{
  it('accepts registered actions with exact instance authority',()=>expect(actionPayload(view,definition,'set_params',{speed:2})).toEqual({instanceID:'one',definitionVersion:2,action:'set_params',parameters:{speed:2}}));
  it('rejects unregistered actions, stale definitions and malformed parameters',()=>{
    expect(()=>actionPayload(view,definition,'shell',{})).toThrow('unavailable');
    expect(()=>actionPayload({...view,definitionVersion:1},definition,'set_params',{})).toThrow('version');
    expect(()=>actionPayload(view,definition,'set_params',[])).toThrow('object');
  });
  it('rejects non-JSON, dangerous keys, deep nesting and oversized payloads',()=>{
    expect(isJSONObject({value:()=>{}})).toBe(false);expect(isJSONObject({number:Infinity})).toBe(false);
    expect(isJSONObject(JSON.parse('{"nested":{"__proto__":3}}'))).toBe(false);
    expect(isJSONObject({text:'x'.repeat(33000)})).toBe(false);expect(isJSONObject({ok:[2,null,{yes:true}]})).toBe(true);
  });
  it('allows only web URLs, excluding script/data/file links',()=>{expect(safeURL('https://example.com')).toBe('https://example.com/');for(const url of ['javascript:alert(1)','data:text/html,test','file:///etc/passwd','lens-resource://index.html'])expect(safeURL(url)).toBeUndefined();});
});
describe('scene updates',()=>{
  it('rejects stale scene paint while accepting independent status',()=>{const current={...initialState,scene:{...initialState.scene,revision:7,instances:[view]}};const next=applyUpdate(current,{scene:{...initialState.scene,revision:6},status:'Listening'});expect(next.scene).toBe(current.scene);expect(next.status).toBe('Listening');});
  it('supports focus, split, and grid from the same immutable scene',()=>{const scene={...initialState.scene,instances:[view,{...view,id:'two'}],focusedInstanceID:'two'};expect(visibleInstances(scene).map(v=>v.id)).toEqual(['two']);expect(visibleInstances({...scene,layout:'split'})).toHaveLength(2);expect(visibleInstances({...scene,layout:'grid'})).toHaveLength(2);});
});
describe('generated contract',()=>{
  it('allows the fixed offline import set only',()=>{for(const path of ['react','react-dom/client','@nova/components','d3','three'])expect(permittedImport(path)).toBe(true);for(const path of ['https://example.com/module.js','node:fs','react-dom/server','../escape','@evil/code','@nova/components/internal','@nova/credentials'])expect(permittedImport(path)).toBe(false);});
  it('validates artifact identity, source, examples and actions',()=>{expect(()=>validateArtifact(artifact)).not.toThrow();expect(()=>validateArtifact({...artifact,source:''})).toThrow();expect(()=>validateArtifact({...artifact,examples:Array(9).fill({})})).toThrow();expect(()=>validateArtifact({...artifact,definition:{...definition,renderer:'weather'}})).toThrow();});
});
