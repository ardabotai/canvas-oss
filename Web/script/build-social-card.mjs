// Regenerate both public exports from the brand kit's font, logo and sample artwork.
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";

const source = new URL("../../Design/canvas/", import.meta.url);
const web = new URL("../public/brand/canvas/", import.meta.url);
const asset = (path) => readFile(new URL(path, source), "base64");
const logo = await asset("logo-light.svg");
const font = await asset("fonts/FragmentMono.woff2");
const weather = await asset("weather.png");
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-labelledby="title">
  <title id="title">canvas — give your ai agent a screen. a sample weather dashboard.</title>
  <style>
    @font-face { font-family: Fragment; src: url(data:font/woff2;base64,${font}) format('woff2'); }
    text { font-family: Fragment, monospace; }
  </style>
  <rect width="1200" height="630" fill="#f5f4f0"/>
  <image x="60" y="49" width="242" height="75" href="data:image/svg+xml;base64,${logo}"/>
  <g fill="#202020" font-size="57" letter-spacing="-2.5" stroke="#202020" stroke-width="1.15">
    <text x="60" y="262">give your ai</text>
    <text x="60" y="333">agent a screen.</text>
  </g>
  <g fill="#414140" font-size="26" letter-spacing="-0.9">
    <text x="60" y="455">turn a chat into a live dashboard,</text>
    <text x="60" y="497">a game, or a tool built for you.</text>
  </g>
  <image x="615" y="45" width="540" height="540" href="data:image/png;base64,${weather}"/>
  <g fill="#f5f4f0">
    <text x="652" y="109" font-size="24">san francisco</text>
    <text x="645" y="225" font-size="100" letter-spacing="-8">68°</text>
    <text x="652" y="270" font-size="23">partly cloudy</text>
  </g>
</svg>\n`;

// Render locally with the embedded font so shares never require a font request.
const browser = await chromium.launch({ channel: "chromium" });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent('<style>body{margin:0}svg{display:block}</style>' + svg);
  const loaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].some((font) => font.status === "loaded");
  });
  if (!loaded) throw new Error("Fragment Mono failed to load");
  const png = await page.screenshot();
  for (const dir of [source, web]) {
    await writeFile(new URL("social-card.svg", dir), svg);
    await writeFile(new URL("social-card.png", dir), png);
  }
} finally {
  await browser.close();
}
