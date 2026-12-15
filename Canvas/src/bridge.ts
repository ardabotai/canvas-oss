import type { ActionPayload, JSONObject, NativeMessage, Scene, ViewDefinition, ViewInstance } from './contracts';
export function post(message: NativeMessage) { window.webkit?.messageHandlers?.lens?.postMessage(message); }
export function intent(text: string) { const trimmed = text.trim(); if (trimmed && trimmed.length <= 16000) post({ type: 'intent', payload: { text: trimmed } }); }
export function isJSONObject(value: unknown): value is JSONObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const valid=(item:unknown,depth=0):boolean=>{
    if(depth>20)return false;
    if(item===null||typeof item==='string'||typeof item==='boolean')return true;
    if(typeof item==='number')return Number.isFinite(item);
    if(Array.isArray(item))return item.every(child=>valid(child,depth+1));
    if(typeof item!=='object'||!item||Object.getPrototypeOf(item)!==Object.prototype)return false;
    return Object.entries(item).every(([key,child])=>!['__proto__','constructor','prototype'].includes(key)&&valid(child,depth+1));
  };
  try { return valid(value)&&JSON.stringify(value).length<=32000; } catch { return false; }
}
export function actionPayload(instance: Pick<ViewInstance, 'id'|'definitionVersion'>, definition: ViewDefinition, action: string, parameters: unknown = {}): ActionPayload {
  if (!definition.actions.includes(action)) throw new Error(`Action unavailable: ${action}`);
  if (definition.version !== instance.definitionVersion) throw new Error('View version has changed.');
  if (!isJSONObject(parameters)) throw new Error('Action parameters must be a small JSON object.');
  return { instanceID: instance.id, definitionVersion: instance.definitionVersion, action, parameters };
}
export function visibleInstances(scene: Scene) {
  if (scene.layout === 'focus') return [scene.instances.find(v => v.id === scene.focusedInstanceID) ?? scene.instances[0]].filter(Boolean) as ViewInstance[];
  const visible = scene.instances.slice(0, 4);
  const focused = scene.instances.find(view => view.id === scene.focusedInstanceID);
  if (focused && !visible.some(view => view.id === focused.id) && visible.length) visible[visible.length - 1] = focused;
  return visible;
}
export function safeURL(value: unknown, allowHTTP = false): string | undefined {
  if (typeof value !== 'string') return;
  try { const url = new URL(value); if (url.protocol === 'https:' || (allowHTTP && url.protocol === 'http:')) return url.href; } catch { /* Invalid source is intentionally not clickable. */ }
}
export function sourceHost(value: unknown) { const url = safeURL(value, true); return url ? new URL(url).hostname.replace(/^www\./,'') : 'Source'; }
