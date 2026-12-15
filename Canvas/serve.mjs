import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
const root = resolve('dist');
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.wasm':'application/wasm','.map':'application/json'};
createServer(async (req,res) => {
  const path = resolve(root, '.' + (new URL(req.url, 'http://localhost').pathname === '/' ? '/index.html' : new URL(req.url, 'http://localhost').pathname));
  if (!path.startsWith(root + '/')) { res.writeHead(403).end(); return; }
  try { const body=await readFile(path); res.writeHead(200, {'Content-Type':types[extname(path)] ?? 'application/octet-stream','Cache-Control':'no-store'}).end(body); }
  catch { res.writeHead(404).end(); }
}).listen(Number(process.env.PORT ?? 4178), '127.0.0.1', () => console.log(`Nova canvas http://127.0.0.1:${process.env.PORT ?? 4178}`));
