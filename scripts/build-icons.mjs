// Generates the raster app icons (PWA manifest + apple-touch-icon) from the
// canonical symbol in public/logo.svg. The symbol itself is theme-aware, but
// raster icons cannot switch with the OS theme, so they bake in the
// high-contrast light-background / dark-symbol variant that stays legible on
// any launcher or home-screen surface.
import { readFileSync } from "node:fs";
import sharp from "sharp";

const SOURCE = "public/logo.svg";
const LIGHT_BG = "#f7f7f8";
const DARK_FG = "#18181b";

const source = readFileSync(SOURCE, "utf8");
const path = source.match(/<path[^>]*\sd="([^"]+)"/);
if (!path) throw new Error(`no <path d="..."> found in ${SOURCE}`);
const d = path[1];

// The artwork keeps a natural ~20% margin inside its 256 viewBox, which is
// comfortably inside a maskable safe zone, so the glyph is drawn 1:1.
function appIconSvg(size) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="${size}" height="${size}">
  <rect width="256" height="256" fill="${LIGHT_BG}"/>
  <path fill="${DARK_FG}" d="${d}"/>
</svg>`;
}

const targets = [
  { file: "public/apple-touch-icon.png", size: 180 },
  { file: "public/icon-192.png", size: 192 },
  { file: "public/icon-512.png", size: 512 },
];

for (const { file, size } of targets) {
  await sharp(Buffer.from(appIconSvg(size)))
    .png()
    .toFile(file);
  console.log(`wrote ${file} (${size}x${size})`);
}
