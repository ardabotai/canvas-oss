import type { GeneratedArtifact } from './contracts';
import { isJSONObject } from './bridge';
export const ALLOWED_IMPORTS = ['react','react/jsx-runtime','react-dom/client','@nova/components','d3','three'] as const;
export function validateArtifact(artifact: GeneratedArtifact) {
  if(artifact?.format && !['react','json-render'].includes(artifact.format))throw new Error('Unknown artifact format.');
  if (!artifact || typeof artifact.id !== 'string' || !artifact.id || artifact.id.length>160) throw new Error('Artifact identity is missing.');
  if (typeof artifact.source !== 'string' || !artifact.source.trim() || artifact.source.length > 240000) throw new Error('Artifact source is missing or too large.');
  if (!artifact.definition || !Number.isInteger(artifact.definition.version) || artifact.definition.version < 1) throw new Error('Artifact version is invalid.');
  if (artifact.definition.renderer !== 'generated') throw new Error('Artifact renderer must be generated.');
  if (!Array.isArray(artifact.definition.actions) || artifact.definition.actions.some(value=>!['set_params','navigate.back','source.open','source.refresh'].includes(value))) throw new Error('Generated view requests an unavailable capability.');
  if (!isJSONObject(artifact.initialParams)) throw new Error('Artifact initial parameters are invalid.');
  if (!Array.isArray(artifact.examples) || artifact.examples.length>8 || artifact.examples.some(value=>!isJSONObject(value))) throw new Error('Artifact examples are invalid.');
  if (!Array.isArray(artifact.definition.dataAdapters) || artifact.definition.dataAdapters.some(value=>typeof value!=='string')) throw new Error('Generated data adapters must be registered by the host.');
}
export function permittedImport(path:string) { return (ALLOWED_IMPORTS as readonly string[]).includes(path); }
export function jsonSafe(value: unknown): unknown { return JSON.parse(JSON.stringify(value)); }
