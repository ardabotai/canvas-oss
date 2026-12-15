import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFile, writeFile, mkdir, copyFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { CHROME90_RUNTIME_POLYFILLS } from "../lib/chrome90-polyfills.mjs";
const require = createRequire(
  new URL("../../Canvas/package.json", import.meta.url),
);
const { build } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const canvas = fileURLToPath(new URL("../../Canvas/", import.meta.url));
await mkdir(root + "public/renderer", { recursive: true });
execFileSync(
  process.execPath,
  [
    canvas + "node_modules/@tailwindcss/cli/dist/index.mjs",
    "-i",
    "src/json-ui/tailwind.css",
    "-o",
    "src/json-ui/generated.css",
    "--minify",
  ],
  { cwd: canvas, stdio: "inherit" },
);
// Bundle the exact native renderer and its building blocks. No forked implementation.
const bundle = await build({
  absWorkingDir: root,
  entryPoints: ["script/frame.ts"],
  outfile: "public/renderer/frame.js",
  bundle: true,
  format: "iife",
  minify: true,
  write: false,
  // Chromecast Ultra is Chrome ~90. es2022 keeps class static blocks
  // (`static{…}`, e.g. json-render OrderedDict) that Ultra cannot parse.
  target: "chrome90",
  banner: { js: CHROME90_RUNTIME_POLYFILLS },
  nodePaths: [canvas + "node_modules"],
  plugins: [
    {
      name: "web-compiler",
      setup(b) {
        b.onLoad({ filter: /artifact\.tsx$/ }, async (args) => {
          const source = await readFile(args.path, "utf8");
          const compilerFetch =
            "const response = await fetch('./assets/esbuild.wasm');";
          if (!source.includes(compilerFetch))
            throw Error(
              "Shared compiler initialization changed; update the web sandbox adapter before building.",
            );
          const mediaPaint =
            "if([...mount.querySelectorAll('svg,canvas,img,video')].some(visible))return true;";
          if (!source.includes(mediaPaint))
            throw Error(
              "Shared paint validation changed; update the Web media adapter.",
            );
          const webSource =
            "import { mediaSource as novaMediaSource } from " +
            JSON.stringify(root + "control/media-policy.ts") +
            ";\n" +
            source.replace(
              mediaPaint,
              mediaPaint +
                "if([...mount.querySelectorAll('nova-video,iframe')].some(e=>visible(e)&&novaMediaSource(e.getAttribute('src')||e.getAttribute('data-nova-media-src'))))return true;",
            );
          return {
            loader: "tsx",
            resolveDir: canvas + "src",
            contents: webSource.replace(
              compilerFetch,
              "const response = new Response((window as any).__novaWasm);",
            ),
          };
        });
      },
    },
  ],
});
// Dev startup may overlap an existing server. Never serve a partially written
// compiler or runtime to a browser that is reopening a saved component.
async function publish(path, bytes) {
  const temporary = path + "." + process.pid + ".tmp";
  await writeFile(temporary, bytes);
  await rename(temporary, path);
}
for (const output of bundle.outputFiles)
  await publish(output.path, output.contents);
const wasmPath = root + "public/renderer/esbuild.wasm";
await copyFile(
  canvas + "node_modules/esbuild-wasm/esbuild.wasm",
  wasmPath + "." + process.pid + ".tmp",
);
await rename(wasmPath + "." + process.pid + ".tmp", wasmPath);
await publish(
  root + "public/renderer/tokens.css",
  await readFile(canvas + "src/tokens.css"),
);

await build({
  absWorkingDir: root,
  entryPoints: ["script/offline.tsx"],
  outfile: "public/offline.js",
  bundle: true,
  minify: true,
  target: "chrome90",
  banner: { js: CHROME90_RUNTIME_POLYFILLS },
  define: { "process.env.NODE_ENV": '"production"' },
});
