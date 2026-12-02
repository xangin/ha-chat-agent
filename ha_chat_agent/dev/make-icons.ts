// Generates icon.png (128x128) and logo.png (250x100) without image libraries:
// a rounded blue square with a white chat bubble and three dots. Run: node dev/make-icons.ts
import fs from 'node:fs';
import zlib from 'node:zlib';

type RGBA = [number, number, number, number];

function png(w: number, h: number, px: (x: number, y: number) => RGBA): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      // 4x supersampling for smooth edges
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
        const c = px(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4);
        r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3];
      }
      const o = y * (w * 4 + 1) + 1 + x * 4;
      raw[o] = a ? Math.round(r / a) : 0; raw[o + 1] = a ? Math.round(g / a) : 0; raw[o + 2] = a ? Math.round(b / a) : 0; raw[o + 3] = Math.round((a / 16) * 255);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const v of buf) c = crcTable[(c ^ v) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const roundRect = (x: number, y: number, x0: number, y0: number, x1: number, y1: number, r: number) => {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= x0 && x <= x1 && y >= y0 && y <= y1;
};
const BLUE: RGBA = [3, 169, 244, 1], WHITE: RGBA = [255, 255, 255, 1], NONE: RGBA = [0, 0, 0, 0];

/** The mark in a unit square (0..1). */
function mark(u: number, v: number): RGBA {
  if (!roundRect(u, v, 0, 0, 1, 1, 0.22)) return NONE;
  const bubble = roundRect(u, v, 0.18, 0.22, 0.82, 0.66, 0.12);
  const tail = v >= 0.6 && v <= 0.8 && u >= 0.28 && u <= 0.44 && u - 0.28 <= (0.8 - v) * 0.8;
  if (bubble || tail) {
    for (const dx of [0.35, 0.5, 0.65]) if ((u - dx) ** 2 + (v - 0.44) ** 2 <= 0.05 ** 2) return BLUE;
    return WHITE;
  }
  return BLUE;
}

fs.writeFileSync('icon.png', png(128, 128, (x, y) => mark(x / 128, y / 128)));
fs.writeFileSync('logo.png', png(250, 100, (x, y) => {
  if (x >= 75 && x < 175) return mark((x - 75) / 100, y / 100);
  return NONE;
}));
console.log('icon.png, logo.png written');
