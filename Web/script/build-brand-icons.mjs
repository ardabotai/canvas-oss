// Run with Node 22+: node Web/script/build-brand-icons.mjs
// Static assets are checked in; no image processing is needed when serving them.
import { createRequire } from "node:module";
import { mkdir, writeFile, readFile } from "node:fs/promises";
const require = createRequire(import.meta.url);
const nextRequire = createRequire(require.resolve("next/package.json"));
const sharp = nextRequire("sharp");
const svg = await readFile(new URL("../public/brand/canvas/app-icon.svg", import.meta.url), "utf8");
const root = new URL("../", import.meta.url);
const png = (size) =>
  sharp(Buffer.from(svg)).resize(size, size).png().toBuffer();

await mkdir(new URL("public/icons/", root), { recursive: true });
await writeFile(new URL("app/icon.svg", root), svg.trimEnd() + "\n");
await writeFile(new URL("app/apple-icon.png", root), await png(180));
for (const size of [192, 512]) {
  await writeFile(
    new URL(`public/icons/canvas-${size}.png`, root),
    await png(size),
  );
}

// ICO directory with PNG entries for small browser-tab sizes.
const sizes = [16, 32, 48];
const images = await Promise.all(sizes.map(png));
const header = Buffer.alloc(6 + images.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);
let offset = header.length;
images.forEach((image, index) => {
  const entry = 6 + index * 16;
  header[entry] = sizes[index];
  header[entry + 1] = sizes[index];
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(image.length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  offset += image.length;
});
await writeFile(
  new URL("app/favicon.ico", root),
  Buffer.concat([header, ...images]),
);
