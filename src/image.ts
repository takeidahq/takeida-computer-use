// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { crc32, deflateSync } from 'node:zlib';

/* Pixels to PNG with node:zlib only. Backend-neutral: a backend hands over RGB. */

export interface PixelFormat {
  readonly bitsPerPixel: 16 | 24 | 32;
  /** Bytes per row, including the scanline pad. */
  readonly stride: number;
  readonly byteOrder: 'lsb' | 'msb';
  readonly redMask: number;
  readonly greenMask: number;
  readonly blueMask: number;
}

const shiftOf = (mask: number): number => (mask === 0 ? 0 : 31 - Math.clz32(mask & -mask));
const bitsOf = (mask: number): number => {
  let n = 0;
  for (let m = mask >>> shiftOf(mask); m & 1; m >>>= 1) n++;
  return n;
};

/** True-colour pixels (16, 24 or 32 bpp, any masks, either byte order) to packed RGB. */
export function toRgb(data: Buffer, width: number, height: number, f: PixelFormat): Buffer {
  const bpp = f.bitsPerPixel / 8;
  if (f.stride < width * bpp || data.length < f.stride * height) throw new RangeError('image data shorter than its size');
  const out = Buffer.allocUnsafe(width * height * 3);
  const chans = [f.redMask, f.greenMask, f.blueMask].map((m) => ({ mask: m >>> 0, shift: shiftOf(m), max: (1 << bitsOf(m)) - 1 }));
  const le = f.byteOrder === 'lsb';
  let o = 0;
  for (let y = 0; y < height; y++) {
    let p = y * f.stride;
    for (let x = 0; x < width; x++, p += bpp) {
      let px: number;
      if (bpp === 4) px = le ? data.readUInt32LE(p) : data.readUInt32BE(p);
      else if (bpp === 3) px = le ? data[p]! | (data[p + 1]! << 8) | (data[p + 2]! << 16) : (data[p]! << 16) | (data[p + 1]! << 8) | data[p + 2]!;
      else px = le ? data.readUInt16LE(p) : data.readUInt16BE(p);
      for (const c of chans) {
        const v = (px & c.mask) >>> c.shift;
        out[o++] = c.max === 255 ? v : c.max === 0 ? 0 : Math.round((v * 255) / c.max);
      }
    }
  }
  return out;
}

/** Downscales RGB so the long side is at most `maxLongSide` (box average; never upscales). */
export function scaleRgb(rgb: Buffer, width: number, height: number, maxLongSide: number): { rgb: Buffer; width: number; height: number; scale: number } {
  const long = Math.max(width, height);
  if (long <= maxLongSide) return { rgb, width, height, scale: 1 };
  const scale = maxLongSide / long;
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = Buffer.allocUnsafe(w * h * 3);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / w));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = y0; sy < y1; sy++) {
        let p = (sy * width + x0) * 3;
        for (let sx = x0; sx < x1; sx++, p += 3) {
          r += rgb[p]!;
          g += rgb[p + 1]!;
          b += rgb[p + 2]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * w + x) * 3;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
    }
  }
  return { rgb: out, width: w, height: h, scale: w / width };
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

/** An 8-bit RGB PNG. Each row uses the Sub filter, which suits screens (flat areas compress well). */
export function encodePng(rgb: Buffer, width: number, height: number): Buffer {
  if (rgb.length !== width * height * 3) throw new RangeError('rgb length does not match the size');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const row = width * 3;
  const raw = Buffer.allocUnsafe((row + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (row + 1);
    const s = y * row;
    raw[o] = 1; // Sub
    for (let i = 0; i < row; i++) raw[o + 1 + i] = (rgb[s + i]! - (i >= 3 ? rgb[s + i - 3]! : 0)) & 0xff;
  }
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
