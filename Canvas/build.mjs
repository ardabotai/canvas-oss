import { build } from 'esbuild';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
// The legacy Swift checkout supplies this generator. Canvas ships its own CSS.
if (existsSync('../script/generate_design_tokens.py')) {
  execFileSync('python3', ['../script/generate_design_tokens.py', '--check'],{stdio:'inherit'});
}
execFileSync('node', ['node_modules/@tailwindcss/cli/dist/index.mjs','-i','src/json-ui/tailwind.css','-o','src/json-ui/generated.css','--minify'],{stdio:'inherit'});
import { mkdir, cp, writeFile, rm } from 'node:fs/promises';
await rm('dist', { recursive: true, force: true });
await mkdir('dist/assets', { recursive: true });
execFileSync('node', ['script/export-json-ui-catalog.mjs'],{stdio:'inherit'});
await cp('src/components/component-library.json', 'dist/component-library.json');
await build({ entryPoints: { canvas: 'src/main.tsx', artifact: 'src/artifact.tsx' }, outdir: 'dist/assets', bundle: true, format: 'iife', target: 'safari18', minify: true, sourcemap: true, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'info' });
await cp('node_modules/esbuild-wasm/esbuild.wasm', 'dist/assets/esbuild.wasm');
const html = (artifact) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src ${artifact ? "'self' data: blob:" : "'self' data: https:"}; media-src ${artifact ? "'none'" : "https:"}; font-src 'self'; connect-src 'self'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><title>Canvas</title><link rel="stylesheet" href="./assets/${artifact ? 'artifact' : 'canvas'}.css"></head><body><div id="root"></div><script src="./assets/${artifact ? 'artifact' : 'canvas'}.js"></script></body></html>`;
await writeFile('dist/index.html', html(false));
await writeFile('dist/artifact.html', html(true));
