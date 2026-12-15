import React, { createContext, useContext, useEffect, useMemo } from 'react';
import { defineCatalog } from '@json-render/core';
import { defineRegistry, JSONUIProvider, Renderer } from '@json-render/react';
import { schema } from '@json-render/react/schema';
import { z } from 'zod';
import type { Scene, ViewDefinition, ViewInstance, PanelSize } from './contracts';
import { defaultComposition, validateComposition, panelSizes } from './composition';
import { post } from './bridge';

type PanelProps = { view: ViewInstance; scene: Scene; catalog: ViewDefinition[]; size: PanelSize };
type Props = { scene: Scene; catalog: ViewDefinition[]; renderPanel: React.ComponentType<PanelProps> };
const PanelContext = createContext<(Props & { panelIDs: string[] }) | null>(null);
// Keep the registry outside the render loop: polling never replaces component types or local control state.
const catalog = defineCatalog(schema, { components: {
  PanelLayout: { props: z.object({ layout: z.enum(['focus','split','grid']) }).strict(), slots: ['default'], description: 'Layout of existing Canvas panels.' },
  Panel: { props: z.object({ instanceID: z.string() }).strict(), description: 'An existing native-owned view.' },
}, actions: {} });
const { registry } = defineRegistry(catalog, { components: {
  PanelLayout: ({ props, children }) => {
    const context = useContext(PanelContext);
    return <div className={`composition-layout layout-${props.layout}`} data-panel-count={context?.panelIDs.length ?? 0} data-renderer="json-render">{children}</div>;
  },
  Panel: ({ props }) => {
    const context = useContext(PanelContext);
    const view = context?.scene.instances.find(instance => instance.id === props.instanceID);
    if (!context || !view) return null;
    const Panel = context.renderPanel;
    const index = context.panelIDs.indexOf(view.id);
    return <Panel view={view} scene={context.scene} catalog={context.catalog} size={panelSizes(context.panelIDs.length)[index] ?? 'full'}/>;
  },
} });

export function CompositionCanvas(props: Props) {
  const { scene } = props;
  const result = useMemo(() => {
    try { return { spec: scene.composition ? validateComposition(scene.composition, scene) : defaultComposition(scene) }; }
    catch (error) { return { spec: defaultComposition(scene), error: error instanceof Error ? error.message : 'Invalid dashboard composition.' }; }
  }, [scene]);
  useEffect(() => {
    if (result.error) post({ type: 'render.receipt', payload: { sceneRevision: scene.revision, status: 'error', message: result.error } });
  }, [result.error, scene.revision]);
  const panelIDs = (result.spec.elements[result.spec.root].children ?? []).map(id => String(result.spec.elements[id].props.instanceID));
  return <PanelContext.Provider value={{...props, panelIDs}}>
    {result.error && <p className="composition-error" role="status">This layout could not be applied. Your views are still available.</p>}
    <JSONUIProvider registry={registry}>
      <Renderer spec={result.spec} registry={registry}/>
    </JSONUIProvider>
  </PanelContext.Provider>;
}
