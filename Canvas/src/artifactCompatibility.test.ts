import {describe,it,expect} from 'vitest';
import {compatibleTapProps,supportsTapCompatibility} from './artifactCompatibility';
describe('saved component gesture compatibility v1',()=>{
 it('adapts click-only claims without changing handlers or stored props',()=>{
  const props={'data-nova-gesture':'true',onClick:()=>{},style:{position:'absolute'}};
  expect(compatibleTapProps('div',props)).toEqual({...props,'data-nova-gesture':'tap'});
  expect(props['data-nova-gesture']).toBe('true');
  expect(compatibleTapProps(()=>null,props)).toBe(props);
 });
 it('keeps drawing and unknown interaction claims',()=>{
  for(const props of [{'data-nova-gesture':'true'},{'data-nova-gesture':'draw',onClick:()=>{}},{'data-nova-gesture':'true',onClick:()=>{},onPointerMove:()=>{}}])expect(compatibleTapProps('div',props)).toBe(props);
  expect(supportsTapCompatibility('data-nova-gesture onClick')).toBe(true);
  for(const handler of ['onTouchMove','onPointerDown','onMouseDown','addEventListener','useImperativeHandle'])expect(supportsTapCompatibility(`data-nova-gesture ${handler}`)).toBe(false);
 });
});
