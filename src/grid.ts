// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

/* A coordinate grid drawn over a capture, so a caller (an agent) can read exact positions off the picture before it
 * acts. Lines are at fractions of the window, the same units `act` takes, at the same pixel `act` maps a fraction to
 * (floor(f × size)): a click at a labelled crossing lands on it. Drawn on the raw pixels with a built-in digit font;
 * no dependencies. */

/** 3×5 glyphs for 0–9 and the dot, one row per string. */
const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  '.': ['000', '000', '000', '000', '010'],
};
/** Each glyph pixel drawn as a 2×2 block: legible on a downscaled capture. */
const DOT = 2;
const GLYPH_W = 3 * DOT;
const GLYPH_H = 5 * DOT;
const GAP = DOT;
const PAD = 2;
const LINE: readonly [number, number, number] = [230, 0, 0];
const INK: readonly [number, number, number] = [200, 0, 0];
const PAPER: readonly [number, number, number] = [255, 255, 255];

/** The grid's step, as a fraction: from 0.02 (50 lines) to 0.5 (one line each way). */
export const GRID_STEP = { min: 0.02, max: 0.5, default: 0.1 } as const;

/** A fraction as its label: up to two decimals, trailing zeros dropped (0.1, 0.25, 0.5). */
export function gridLabel(f: number): string {
  return String(Math.round(f * 100) / 100);
}

/** The fractions a step draws lines at: every multiple strictly between 0 and 1. */
export function gridFractions(step: number): number[] {
  const out: number[] = [];
  const n = Math.round(1 / step);
  for (let k = 1; k * step < 1 - 1e-9 && k <= n; k++) out.push(Math.round(k * step * 1e6) / 1e6);
  return out;
}

/** The pixel a fraction is drawn at in an image `size` wide or high: where `act` lands for it. */
export const gridPixel = (f: number, size: number): number => Math.min(size - 1, Math.floor(f * size));

/** Draws the grid onto packed RGB in place. */
export function drawGrid(rgb: Buffer, width: number, height: number, step: number = GRID_STEP.default): void {
  const set = (x: number, y: number, c: readonly [number, number, number]): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const o = (y * width + x) * 3;
    rgb[o] = c[0];
    rgb[o + 1] = c[1];
    rgb[o + 2] = c[2];
  };
  const fractions = gridFractions(step);
  // Lines first: one pixel wide, the whole length.
  for (const f of fractions) {
    const x = gridPixel(f, width);
    for (let y = 0; y < height; y++) set(x, y, LINE);
    const y = gridPixel(f, height);
    for (let x2 = 0; x2 < width; x2++) set(x2, y, LINE);
  }
  // Then labels, on paper, over the lines: x along the top edge, y down the left edge.
  const label = (text: string, left: number, top: number): void => {
    const w = text.length * (GLYPH_W + GAP) - GAP + 2 * PAD;
    const h = GLYPH_H + 2 * PAD;
    if (left + w > width || top + h > height) return;
    for (let y = top; y < top + h; y++) for (let x = left; x < left + w; x++) set(x, y, PAPER);
    let cx = left + PAD;
    for (const ch of text) {
      const g = GLYPHS[ch];
      if (g !== undefined) {
        for (let r = 0; r < 5; r++) {
          for (let c = 0; c < 3; c++) {
            if (g[r]![c] !== '1') continue;
            for (let dy = 0; dy < DOT; dy++) for (let dx = 0; dx < DOT; dx++) set(cx + c * DOT + dx, top + PAD + r * DOT + dy, INK);
          }
        }
      }
      cx += GLYPH_W + GAP;
    }
  };
  for (const f of fractions) {
    label(gridLabel(f), gridPixel(f, width) + 2, 1);
    label(gridLabel(f), 1, gridPixel(f, height) + 2);
  }
}
