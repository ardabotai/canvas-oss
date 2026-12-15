import { createServer } from "node:http";
import { renderPreview } from "./render.mjs";
// This worker has no Nova screen credentials, volumes, or access to control networks.
let busy = false;
createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.url !== "/render" || req.method !== "POST") {
    res.writeHead(404);
    return res.end("{}");
  }
  if (busy) {
    res.writeHead(503);
    return res.end('{"error":"Preview worker busy."}');
  }
  busy = true;
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 400000) throw Error();
      chunks.push(chunk);
    }
    const result = await renderPreview(
      JSON.parse(Buffer.concat(chunks).toString()),
    );
    res.end(JSON.stringify(result));
  } catch {
    res.writeHead(422);
    res.end(
      '{"error":"Preview rendering failed or timed out. Inspect get_console and the private browser preview."}',
    );
  } finally {
    busy = false;
  }
}).listen(Number(process.env.PORT || 4002), "0.0.0.0");
