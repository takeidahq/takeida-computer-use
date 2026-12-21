// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { inflateSync } from 'node:zlib';

/** Decodes our own PNGs (8-bit RGB, Sub filter) back to pixels, to check what was captured. */
export function decodePng(png: Buffer): { width: number; height: number; rgb: Buffer } {
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('latin1', pos + 4, pos + 8);
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    }
    if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const row = width * 3;
  const rgb = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (row + 1)];
    for (let i = 0; i < row; i++) {
      const v = raw[y * (row + 1) + 1 + i]!;
      const left = i >= 3 ? rgb[y * row + i - 3]! : 0;
      rgb[y * row + i] = f === 1 ? (v + left) & 0xff : v;
    }
  }
  return { width, height, rgb };
}
