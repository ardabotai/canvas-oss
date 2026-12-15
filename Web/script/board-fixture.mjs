import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
const require = createRequire(
  new URL("../../Canvas/package.json", import.meta.url),
);
const { build } = require("esbuild");
const root = new URL("../", import.meta.url);
const bundle = await build({
  absWorkingDir: root.pathname,
  entryPoints: ["script/board-fixture.tsx"],
  bundle: true,
  write: false,
  target: "chrome90",
  define: { "process.env.NODE_ENV": '"production"' },
});
const html =
  '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Canvas board QA</title><style>body{background:#080808;color:white;font:18px system-ui;margin:0}nav{display:flex;gap:10px;align-items:center;padding:10px;flex-wrap:wrap}button{font:inherit;padding:10px}.stage{position:absolute;inset:80px 0 0}.component-surface{position:absolute;inset:0}.component-frame{width:100%;height:100%;border:0}</style><div id="app"></div><script src="/fixture.js"></script>';
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/") {
    res.setHeader("content-type", "text/html");
    res.end(html);
    return;
  }
  if (path === "/fixture.js") {
    res.setHeader("content-type", "text/javascript");
    res.end(bundle.outputFiles[0].contents);
    return;
  }
  const file = path === "/appliance" ? "/offline.html" : path;
  if (
    ![
      "/offline.html",
      "/brand/canvas/fonts/FragmentMono.woff2",
      "/brand/canvas/mark.svg",
      "/offline.js",
      "/sw.js",
      "/renderer/frame.js",
      "/renderer/frame.css",
      "/renderer/tokens.css",
      "/renderer/esbuild.wasm",
    ].includes(file)
  ) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader(
    "content-type",
    file.endsWith(".js")
      ? "text/javascript"
      : file.endsWith(".css")
        ? "text/css"
        : file.endsWith(".wasm")
          ? "application/wasm"
          : file.endsWith(".woff2")
            ? "font/woff2"
            : file.endsWith(".svg")
              ? "image/svg+xml"
              : "text/html",
  );
  res.end(await readFile(new URL("public" + file, root)));
});
server.listen(Number(process.env.PORT || 4194), "127.0.0.1", () =>
  console.log("Synthetic board QA: http://127.0.0.1:" + server.address().port),
);
