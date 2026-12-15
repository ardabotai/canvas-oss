import {build} from 'esbuild';
import {mkdir,writeFile} from 'node:fs/promises';
import {z} from 'zod';
await mkdir('node_modules/.cache',{recursive:true});
await build({entryPoints:['src/json-ui/catalog.ts'],outfile:'node_modules/.cache/nova-json-ui-catalog.mjs',bundle:true,platform:'node',format:'esm',packages:'external'});
const {definitionsByName}=await import('../node_modules/.cache/nova-json-ui-catalog.mjs');
const components=Object.fromEntries(Object.entries(definitionsByName).map(([name,def])=>[name,{props:z.toJSONSchema(def.props),events:def.events??[],slots:def.slots??[],description:def.description}]));
await mkdir('dist',{recursive:true});
await writeFile('dist/json-ui-catalog.json',JSON.stringify({version:1,package:'@json-render/shadcn',packageVersion:'0.21.0',components},null,2)+'\n');
