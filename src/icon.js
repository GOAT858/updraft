// Draws the menu-bar icon (an arrow rising through a ring) as a template PNG,
// so the app ships no image files.
import zlib from 'node:zlib';

const SIZE = 36; // 18pt at 2x

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function coverage(x, y) {
  const cx = SIZE / 2, cy = SIZE / 2;
  const ring = 1 - Math.min(1, Math.max(0, Math.abs(Math.hypot(x - cx, y - cy) - 15) - 1.2));
  // An arrow rising through the ring: a shaft and a chevron head.
  const w = 1.6;
  const shaft = segDist(x, y, cx, cy + 8, cx, cy - 7);
  const left = segDist(x, y, cx, cy - 8, cx - 6.5, cy - 1.5);
  const right = segDist(x, y, cx, cy - 8, cx + 6.5, cy - 1.5);
  const arrow = 1 - Math.min(1, Math.max(0, Math.min(shaft, left, right) - w));
  return Math.max(ring, arrow);
}

export function trayIconPng() {
  const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
  for (let y = 0; y < SIZE; y++) {
    raw[y * (SIZE * 4 + 1)] = 0;
    for (let x = 0; x < SIZE; x++) {
      let a = 0;
      for (const [ox, oy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) a += coverage(x + ox, y + oy);
      const i = y * (SIZE * 4 + 1) + 1 + x * 4;
      raw[i] = raw[i + 1] = raw[i + 2] = 0;
      raw[i + 3] = Math.round((a / 4) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
