import { createRequire } from "node:module";
const require = createRequire(
  new URL("../../Canvas/package.json", import.meta.url),
);
const { build } = require("esbuild");
await build({
  entryPoints: [new URL("./entry.tsx", import.meta.url).pathname],
  outfile: new URL("./dist/preview.js", import.meta.url).pathname,
  bundle: true,
  minify: true,
  format: "iife",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: { "@": new URL("../", import.meta.url).pathname },
  tsconfig: new URL("../tsconfig.json", import.meta.url).pathname,
});
