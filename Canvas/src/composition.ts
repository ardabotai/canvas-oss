import type { Spec } from '@json-render/core';
import type { Scene, PanelSize } from './contracts';
import { visibleInstances } from './bridge';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
export const MAX_PANELS = 4;

/** Only authored panels may enter json-render. Its expression/action language is deliberately unavailable. */
export function validateComposition(value: unknown, scene: Scene): Spec {
  if (!record(value) || !exact(value, ['root', 'elements']) || typeof value.root !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(value.root) || !record(value.elements)) throw new Error('Invalid dashboard composition.');
  const elements = value.elements;
  if (Object.keys(elements).length < 2 || Object.keys(elements).length > MAX_PANELS + 1) throw new Error('A dashboard needs between one and four panels.');
  const root = Object.hasOwn(elements, value.root) ? elements[value.root] : undefined;
  if (!record(root) || !exact(root, ['type', 'props', 'children']) || root.type !== 'PanelLayout' || !record(root.props) || !exact(root.props, ['layout']) || !['focus', 'split', 'grid'].includes(String(root.props.layout)) || !Array.isArray(root.children)) throw new Error('Invalid dashboard layout.');
  if (!root.children.length || root.children.length > MAX_PANELS || new Set(root.children).size !== root.children.length) throw new Error('Duplicate or missing dashboard panels.');
  const instances = new Set(scene.instances.map(instance => instance.id));
  const used = new Set<string>();
  for (const id of root.children) {
    if (typeof id !== 'string' || id === value.root || !Object.hasOwn(elements, id)) throw new Error('Invalid dashboard panel reference.');
    const element = elements[id];
    if (!record(element) || !exact(element, ['type', 'props', 'children']) || element.type !== 'Panel' || !record(element.props) || !exact(element.props, ['instanceID']) || typeof element.props.instanceID !== 'string' || (element.children !== undefined && (!Array.isArray(element.children) || element.children.length !== 0))) throw new Error('Dashboard panels cannot add actions, children, or arbitrary props.');
    const instanceID = element.props.instanceID;
    if (!instances.has(instanceID) || used.has(instanceID)) throw new Error('Dashboard panels must reference distinct existing views.');
    used.add(instanceID);
  }
  if (Object.keys(elements).length !== root.children.length + 1) throw new Error('Dashboard contains unreachable elements.');
  return value as unknown as Spec;
}

export function defaultComposition(scene: Scene): Spec {
  const panels = visibleInstances(scene).slice(0, MAX_PANELS);
  return { root: 'dashboard', elements: {
    dashboard: { type: 'PanelLayout', props: { layout: ['focus','split','grid'].includes(scene.layout) ? scene.layout : 'focus' }, children: panels.map(view => `panel-${view.id}`) },
    ...Object.fromEntries(panels.map(view => [`panel-${view.id}`, { type: 'Panel', props: { instanceID: view.id } }])),
  }};
}

/** Sizes select authored layouts; they never zoom a desktop card. */
export function panelSizes(count: number): PanelSize[] {
  return count <= 0 ? [] : count === 1 ? ['full'] : count === 2 ? ['half','half'] : count === 3 ? ['half','quarter','quarter'] : ['quarter','quarter','quarter','quarter'];
}
