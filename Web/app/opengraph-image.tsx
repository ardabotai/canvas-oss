import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { brand } from "@/lib/brand";
// Keep shared previews static and independent of any screen or pairing session.
export const alt = brand.imageAlt;
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export default async function Image() {
  const image = await readFile(join(process.cwd(), "public/brand/canvas/social-card.png"));
  return new Response(new Uint8Array(image), { headers: { "content-type": contentType } });
}
