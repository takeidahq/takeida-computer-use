// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from 'vitest';

import { validateStep } from '../../src/actions.js';
import { drawGrid, GRID_STEP, gridFractions, gridLabel, gridPixel } from '../../src/grid.js';

const white = (w: number, h: number): Buffer => Buffer.alloc(w * h * 3, 255);
const px = (rgb: Buffer, w: number, x: number, y: number): number[] => [...rgb.subarray((y * w + x) * 3, (y * w + x) * 3 + 3)];

describe('the coordinate grid', () => {
  it('lines at every multiple of the step, strictly inside', () => {
    expect(gridFractions(0.25)).toEqual([0.25, 0.5, 0.75]);
    expect(gridFractions(0.1)).toEqual([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
    expect(gridFractions(0.3)).toEqual([0.3, 0.6, 0.9]);
    expect(gridLabel(0.25)).toBe('0.25');
    expect(gridLabel(0.5)).toBe('0.5');
  });

  it('each line is one pixel wide at floor(f × size): the pixel act lands on', () => {
    const w = 200;
    const h = 100;
    const rgb = white(w, h);
    drawGrid(rgb, w, h, 0.25);
    // Far from the labels (they sit by the top and left edges).
    for (const f of [0.25, 0.5, 0.75]) {
      const x = gridPixel(f, w);
      expect(px(rgb, w, x, 80)).toEqual([230, 0, 0]);
      expect(px(rgb, w, x - 1, 80)).toEqual([255, 255, 255]);
      expect(px(rgb, w, x + 1, 80)).toEqual([255, 255, 255]);
      const y = gridPixel(f, h);
      expect(px(rgb, w, 170, y)).toEqual([230, 0, 0]);
      expect(px(rgb, w, 170, y - 1)).toEqual([255, 255, 255]);
    }
    expect([gridPixel(0.25, 200), gridPixel(0.5, 100), gridPixel(1, 100)]).toEqual([50, 50, 99]);
  });

  it('labels sit by the edges, on white, beside their lines', () => {
    const w = 400;
    const h = 300;
    const rgb = white(w, h);
    drawGrid(rgb, w, h, 0.5);
    // The "0.5" label for x is just right of x = 200, at the top: some of its ink is there.
    const ink = (x0: number, y0: number, x1: number, y1: number): number => {
      let n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (px(rgb, w, x, y)[1] === 0 && px(rgb, w, x, y)[0] === 200) n++;
      return n;
    };
    expect(ink(202, 1, 230, 16)).toBeGreaterThan(10);
    expect(ink(1, 152, 30, 167)).toBeGreaterThan(10);
  });

  it('a capture is clean unless the grid is asked for; the option is checked', () => {
    expect(validateStep({ a: 'capture' })).toEqual({ a: 'capture' });
    expect(validateStep({ a: 'capture', grid: true })).toEqual({ a: 'capture', grid: true });
    expect(validateStep({ a: 'capture', grid: { step: 0.05 } })).toEqual({ a: 'capture', grid: { step: 0.05 } });
    for (const bad of [{ step: 0.001 }, { step: 0.9 }, { step: 'x' }, { every: 0.1 }, 'yes']) {
      expect(() => validateStep({ a: 'capture', grid: bad })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    }
    expect([GRID_STEP.min, GRID_STEP.default, GRID_STEP.max]).toEqual([0.02, 0.1, 0.5]);
  });
});
