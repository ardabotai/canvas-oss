import { defineCatalog } from '@json-render/core';
import { schema } from '@json-render/react/schema';
import { shadcnComponentDefinitions as shadcn } from '@json-render/shadcn/catalog';
import { z } from 'zod';

// Versioned, curated surface: no external media, links, portals, scripts or arbitrary CSS.
export const componentNames = ['Card','Stack','Grid','Heading','Text','Badge','Alert','Separator','Progress','Button','Input','Textarea','Checkbox','Switch','Slider','Select'] as const;
const definitions = Object.fromEntries(componentNames.map(name => {
  const definition = shadcn[name];
  const shape = Object.fromEntries(Object.entries(definition.props.shape)
    .filter(([key]) => !['className','checks','validateOn'].includes(key))
    .map(([key, value]) => [key, value.isNullable() ? value.optional() : value]));
  return [name, {...definition, props: z.object(shape).strict()}];
}));
export const novaDefinitions = {
  Screen: { props: z.object({tone: z.enum(['graphite','ocean','forest','plum']).optional()}).strict(), slots: ['default'], description: 'Required full-screen root. Safe areas and microphone clearance are applied by Canvas.' },
  Metric: { props: z.object({label:z.string(),value:z.union([z.string(),z.number()]),unit:z.string().optional()}).strict(), description:'Large labeled value.' },
};
export const definitionsByName = {...definitions,...novaDefinitions};
export const jsonUICatalog = defineCatalog(schema, {components: definitionsByName, actions: {
  'draft.set': {params:z.object({path:z.string(),value:z.unknown()}),description:'Change local draft state only.'},
  'state.save': {params:z.object({}),description:'Save the whole draft through native persistence. Pending and error states are provided.'},
  'params.set': {params:z.object({values:z.record(z.string(),z.unknown())}),description:'Validate and update component parameters through Canvas.'},
}});
