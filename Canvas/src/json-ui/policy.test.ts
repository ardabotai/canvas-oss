import {describe,it,expect} from 'vitest';
import {validateJSONUI} from './policy';
const spec=()=>({root:'screen',elements:{screen:{type:'Screen',props:{},children:['name','save']},name:{type:'Input',props:{label:'Name',name:'name',value:{$bindState:'/draft/name'}}},save:{type:'Button',props:{label:'Save'},on:{press:{action:'state.save',params:{}}}}}});
describe('bounded shadcn JSON UI',()=>{
 it('accepts bound forms with native saving',()=>expect(validateJSONUI(spec()).root).toBe('screen'));
 it('rejects host-state writes, arbitrary actions, cycles and unreachable nodes',()=>{
  const write=spec();write.elements.name.props.value.$bindState='/data/secret';expect(()=>validateJSONUI(write)).toThrow();
  const action=spec();action.elements.save.on.press.action='setState';expect(()=>validateJSONUI(action)).toThrow();
  const cycle=spec();cycle.elements.screen.children.push('screen');expect(()=>validateJSONUI(cycle)).toThrow();
  const extra=spec();extra.elements.screen.children=['save'];expect(()=>validateJSONUI(extra)).toThrow();
 });
 it('rejects invalid literal prop types',()=>{
  const value=spec();Object.assign(value.elements.save.props,{label:123});expect(()=>validateJSONUI(value)).toThrow();
 });
 it('rejects scripts, CSS, raw URLs and undeclared props',()=>{
  for(const props of [{className:'fixed'},{href:'https://example.com'},{dangerouslySetInnerHTML:{__html:'<script/>'}}]){
   const value=spec();Object.assign(value.elements.save.props,props);expect(()=>validateJSONUI(value)).toThrow();
  }
 });
});
