import { describe, expect, it } from 'vitest';
import { defaultComposition, validateComposition } from './composition';
import { freshness, livePolicy } from './live';
import { initialState } from './state';
import type { Scene, ViewDefinition } from './contracts';

const scene: Scene = { ...initialState.scene, instances: ['weather','timer'].map(id => ({ id, definitionID: id, definitionVersion: 1, title: id, params: {}, data: { status: 'ready', value: {}, sources: [] } })), layout: 'split' };
describe('bounded json-render composition', () => {
  it('renders distinct native instances in the selected order', () => {
    const spec = defaultComposition(scene);
    expect(validateComposition(spec, scene)).toEqual(spec);
    expect(spec.elements.dashboard.children).toEqual(['panel-weather','panel-timer']);
  });
  it('accepts the actual native spec root identity without requiring the canvas default', () => {
    const spec = defaultComposition(scene);
    spec.elements.root = spec.elements.dashboard; delete spec.elements.dashboard; spec.root = 'root';
    expect(validateComposition(spec, scene)).toEqual(spec);
  });
  it.each([
    (spec:any) => { spec.elements['panel-weather'].on = { click: { action: 'shell' } }; },
    (spec:any) => { spec.elements['panel-weather'].props.instanceID = { $state: '/secret' }; },
    (spec:any) => { spec.elements['panel-weather'].props.url = 'https://evil.invalid'; },
    (spec:any) => { spec.elements['panel-weather'].props.instanceID = 'not-observed'; },
    (spec:any) => { spec.elements['panel-weather'].children = ['dashboard']; },
    (spec:any) => { spec.elements.dashboard.children.push('panel-weather'); },
    (spec:any) => { spec.elements['panel-timer'].props.instanceID = 'weather'; },
    (spec:any) => { spec.elements.orphan = { type: 'Panel', props: { instanceID: 'timer' } }; },
    (spec:any) => { spec.elements['panel-weather'].type = 'Script'; },
    (spec:any) => { spec.state = { privileges: true }; },
  ])('rejects privilege-bearing and malformed specs %#', mutate => {
    const spec = defaultComposition(scene); mutate(spec); expect(() => validateComposition(spec, scene)).toThrow();
  });
  it('enforces the panel count before traversing a tree', () => {
    const spec = defaultComposition(scene);
    for (let index=0;index<12;index++) spec.elements[`extra-${index}`] = { type: 'Panel', props: { instanceID: 'weather' } };
    expect(() => validateComposition(spec, scene)).toThrow('four');
  });
});
describe('source freshness', () => {
  const policy = { mode: 'poll' as const, intervalSeconds: 60, staleAfterSeconds: 180 };
  it('ages a retained snapshot without manufacturing a newer fetch time', () => {
    const data = { status: 'ready', value: {}, sources: [], fetchedAt: 1000, checkedAt: 1400 };
    expect(freshness(data, policy, 1030)).toMatchObject({ stale: false, label: 'Updated just now' });
    expect(freshness(data, policy, 1420)).toMatchObject({ stale: true, label: 'Cached 7m ago' });
    expect(data.fetchedAt).toBe(1000);
  });
  it('does not imply freshness when no provider fetch time exists', () => {
    expect(freshness({ status:'ready', value:{}, sources:[], checkedAt:1000 }, policy, 1000).label).toBe('Update time unavailable');
  });
  it('uses each component cadence, with safe defaults for persisted older definitions', () => {
    const definition = {renderer:'timer',liveUpdate:policy} as ViewDefinition;
    expect(livePolicy(definition)).toBe(policy);
    expect(livePolicy({renderer:'timer'} as ViewDefinition).intervalSeconds).toBe(1);
    expect(livePolicy({...definition,liveUpdate:{...policy,intervalSeconds:NaN}})).toEqual({mode:'poll',intervalSeconds:1,staleAfterSeconds:3});
    expect(livePolicy({renderer:'weather'} as ViewDefinition)).toEqual({mode:'poll',intervalSeconds:60,staleAfterSeconds:180});
    expect(livePolicy({renderer:'generated'} as ViewDefinition)).toEqual({mode:'poll',intervalSeconds:60,staleAfterSeconds:180});
    expect(livePolicy({renderer:'web'} as ViewDefinition)).toEqual({mode:'stream',intervalSeconds:30,staleAfterSeconds:90});
  });
});
