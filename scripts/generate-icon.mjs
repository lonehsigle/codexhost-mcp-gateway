/**
 * Pure-Node PNG icon generator (256x256 RGBA, <= 128 KiB) for assets/icon.png.
 * Draws a crisp blue-to-violet rounded hub icon with converging nodes and center gateway diamond.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(__dirname, "..", "assets", "icon.png");

const SIZE = 256;
const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);

function setPixel(x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const idx = y * (SIZE * 4 + 1) + 1 + x * 4;
  if (a === 255) {
    raw[idx] = r;
    raw[idx + 1] = g;
    raw[idx + 2] = b;
    raw[idx + 3] = 255;
    return;
  }
  const alpha = a / 255;
  const inv = 1 - alpha;
  raw[idx] = Math.round(r * alpha + raw[idx] * inv);
  raw[idx + 1] = Math.round(g * alpha + raw[idx + 1] * inv);
  raw[idx + 2] = Math.round(b * alpha + raw[idx + 2] * inv);
  raw[idx + 3] = Math.min(255, Math.round(a + raw[idx + 3] * inv));
}

function insideRoundedRect(x, y, pad, radius) {
  const min = pad;
  const max = SIZE - 1 - pad;
  if (x < min || x > max || y < min || y > max) return false;
  const cx = x < min + radius ? min + radius : x > max - radius ? max - radius : x;
  const cy = y < min + radius ? min + radius : y > max - radius ? max - radius : y;
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

const leftNodes = [
  [66, 76],
  [54, 128],
  [66, 180],
];
const hub = [132, 128];
const rightOut = [196, 128];

for (let y = 0; y < SIZE; y += 1) {
  raw[y * (SIZE * 4 + 1)] = 0;
  for (let x = 0; x < SIZE; x += 1) {
    if (!insideRoundedRect(x, y, 10, 48)) continue;
    const t = (x + y) / (SIZE * 2);
    const r = Math.round(30 * (1 - t) + 109 * t);
    const g = Math.round(64 * (1 - t) + 40 * t);
    const b = Math.round(215 * (1 - t) + 217 * t);
    setPixel(x, y, r, g, b, 255);

    // Subtle top sheen
    if (y < 120) {
      const sheen = Math.max(0, 1 - y / 120) * 28;
      setPixel(x, y, 255, 255, 255, Math.round(sheen));
    }

    // Connecting lines
    for (const [nx, ny] of leftNodes) {
      const d = distToSegment(x, y, nx, ny, hub[0], hub[1]);
      if (d <= 6.5) setPixel(x, y, 255, 255, 255, d <= 4.5 ? 235 : 120);
    }
    const dOut = distToSegment(x, y, hub[0], hub[1], rightOut[0], rightOut[1]);
    if (dOut <= 8) setPixel(x, y, 125, 249, 255, dOut <= 5.5 ? 255 : 140);

    // Left upstream dots
    for (const [nx, ny] of leftNodes) {
      const d = Math.hypot(x - nx, y - ny);
      if (d <= 15) setPixel(x, y, 255, 255, 255, 255);
      else if (d <= 17) setPixel(x, y, 255, 255, 255, 110);
    }

    // Right unified output node (bright cyan ring)
    const dRight = Math.hypot(x - rightOut[0], y - rightOut[1]);
    if (dRight <= 19) setPixel(x, y, 255, 255, 255, 255);
    if (dRight <= 11) setPixel(x, y, 14, 165, 233, 255);

    // Center gateway hexagon/diamond core
    const manhattan = Math.abs(x - hub[0]) + Math.abs(y - hub[1]);
    if (manhattan <= 34) {
      setPixel(x, y, 255, 255, 255, 255);
    }
    if (manhattan <= 21) {
      setPixel(x, y, 37, 99, 235, 255);
    }
    if (manhattan <= 10) {
      setPixel(x, y, 255, 255, 255, 255);
    }
  }
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  const crc = crc32(Buffer.concat([typeBuf, data])) >>> 0;
  crcBuf.writeUInt32BE(crc, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const idat = deflateSync(raw, { level: 9 });
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk("IHDR", ihdr),
  pngChunk("IDAT", idat),
  pngChunk("IEND", Buffer.alloc(0)),
]);

await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, png);
console.log(`Generated ${outPath} (${png.length} bytes)`);
