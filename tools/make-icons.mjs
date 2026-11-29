// Tekent het app-icoon (nozzle boven een geprint blokje) als PNG, zonder externe pakketten.
// Gebruik: node tools/make-icons.mjs
import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "web", "icons");
mkdirSync(out, { recursive: true });

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- vormen als signed distance functions in een 0..1 coördinatenstelsel
const box = (px, py, cx, cy, hw, hh, r = 0) => {
  const dx = Math.abs(px - cx) - hw + r, dy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
};
// trapezium (nozzle-punt): breed boven, smal onder
const trap = (px, py, cx, top, bot, wTop, wBot) => {
  if (py < top || py > bot) return Math.min(Math.abs(py - top), Math.abs(py - bot)) + 0.0001;
  const t = (py - top) / (bot - top);
  const hw = wTop + (wBot - wTop) * t;
  return Math.abs(px - cx) - hw;
};

function draw(size, { padded = false } = {}) {
  const px = Buffer.alloc(size * size * 4);
  const S = 4; // supersampling
  const scale = padded ? 0.8 : 1; // maskable: veilige zone
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let r = 0, g = 0, b = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const u = (x + (sx + 0.5) / S) / size, v = (y + (sy + 0.5) / S) / size;
      // achtergrond: donker met warme gloed onderaan
      const glow = Math.max(0, 1 - Math.hypot(u - 0.5, v - 0.78) / 0.55);
      let cr = 15 + 60 * glow * glow, cg = 17 + 22 * glow * glow, cb = 21 + 6 * glow * glow;
      const U = 0.5 + (u - 0.5) / scale, V = 0.5 + (v - 0.5) / scale;
      // printbed
      if (box(U, V, 0.5, 0.80, 0.30, 0.018, 0.015) < 0) { cr = 92; cg = 200; cb = 255; }
      // geprint blokje (lagen)
      if (box(U, V, 0.5, 0.70, 0.16, 0.08, 0.02) < 0) {
        const layer = Math.floor((V - 0.62) / 0.032);
        const shade = layer % 2 ? 0.86 : 1;
        cr = 255 * shade; cg = 122 * shade; cb = 61 * shade;
      }
      // nozzle-blok
      if (box(U, V, 0.5, 0.30, 0.17, 0.11, 0.035) < 0) { cr = 238; cg = 241; cb = 246; }
      // koelribben
      for (const yy of [0.25, 0.30, 0.35]) if (box(U, V, 0.5, yy, 0.13, 0.008) < 0) { cr = 180; cg = 186; cb = 198; }
      // nozzle-punt
      if (trap(U, V, 0.5, 0.405, 0.52, 0.07, 0.022) < 0) { cr = 255; cg = 179; cb = 107; }
      // druppel filament
      if (Math.hypot(U - 0.5, V - 0.565) < 0.016) { cr = 255; cg = 122; cb = 61; }
      r += cr; g += cg; b += cb;
    }
    const i = (y * size + x) * 4, n = S * S;
    px[i] = r / n; px[i + 1] = g / n; px[i + 2] = b / n; px[i + 3] = 255;
  }
  return png(size, px);
}

writeFileSync(join(out, "icon-192.png"), draw(192));
writeFileSync(join(out, "icon-512.png"), draw(512, { padded: true }));
writeFileSync(join(out, "apple-touch-icon.png"), draw(180));
console.log("Iconen geschreven naar", out);
