// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { LIMITS, validateBatch, validateStep } from '../../src/actions.js';
import { encodePng, scaleRgb, toRgb } from '../../src/image.js';
import { isPasteChord, keysymForChar, keysymForKey, NAMED_KEYS } from '../../src/keys.js';
import { allowAll, allowlist, combine, rateLimit } from '../../src/policy.js';
import { findCookie, parseXauthority, readCookie } from '../../src/x11/auth.js';
import { decodePng } from '../helpers/png.js';
import { xauthEntry } from '../helpers/xvfb.js';

describe('Xauthority', () => {
  const c7 = Buffer.alloc(16, 7);
  const cw = Buffer.alloc(16, 9);
  const other = Buffer.alloc(16, 5);
  const file = Buffer.concat([
    xauthEntry(3, Buffer.alloc(16, 1), 256, 'thishost'),
    xauthEntry(7, other, 256, 'otherhost'),
    xauthEntry(7, c7, 256, 'thishost'),
    xauthEntry('', cw, 0xffff, ''),
  ]);

  it('the exact display, on this host; then an entry for any display', () => {
    const entries = parseXauthority(file);
    expect(entries).toHaveLength(4);
    expect(findCookie(entries, 7, { local: true }, 'thishost')!.data).toEqual(c7);
    expect(findCookie(entries, 42, { local: true }, 'thishost')!.data).toEqual(cw);
  });

  it("another host's entry is never used for a local connection", () => {
    const entries = parseXauthority(Buffer.concat([xauthEntry(7, other, 256, 'otherhost')]));
    expect(findCookie(entries, 7, { local: true }, 'thishost')).toBeNull();
  });

  it('a socket path with no display number matches only an any-display entry, never a guessed :0', () => {
    const entries = parseXauthority(Buffer.concat([xauthEntry(0, c7, 256, 'thishost')]));
    expect(findCookie(entries, null, { local: true }, 'thishost')).toBeNull();
    expect(findCookie(parseXauthority(file), null, { local: true }, 'thishost')!.data).toEqual(cw);
  });

  it('TCP: an Internet entry for that address', () => {
    const inet = Buffer.concat([Buffer.from([0, 0, 0, 4, 10, 0, 0, 5]), Buffer.from([0, 1]), Buffer.from('7'), Buffer.from([0, 18]), Buffer.from('MIT-MAGIC-COOKIE-1'), Buffer.from([0, 16]), c7]);
    const entries = parseXauthority(inet);
    expect(findCookie(entries, 7, { local: false, host: '10.0.0.5' })!.data).toEqual(c7);
    expect(findCookie(entries, 7, { local: false, host: '10.0.0.6' })).toBeNull();
    expect(findCookie(entries, 7, { local: true }, 'thishost')).toBeNull();
  });

  it('a truncated tail is ignored, never a throw', () => {
    expect(parseXauthority(file.subarray(0, file.length - 3))).toHaveLength(3);
    expect(parseXauthority(Buffer.from([0, 1, 0xff, 0xff]))).toEqual([]);
  });

  it('a missing file is no cookie (connect without auth), not an error', async () => {
    expect(await readCookie('/nonexistent/Xauthority', 1)).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'cu-xa-'));
    writeFileSync(join(dir, 'a'), xauthEntry(7, c7));
    expect((await readCookie(join(dir, 'a'), 7))!.data).toEqual(c7);
  });
});

describe('keys', () => {
  it('every named key has a keysym; characters map to Latin-1 or Unicode keysyms', () => {
    for (const k of NAMED_KEYS) expect([k, keysymForKey(k)]).not.toEqual([k, null]);
    expect(keysymForChar('a')).toBe(0x61);
    expect(keysymForChar('é')).toBe(0xe9);
    expect(keysymForChar('東')).toBe(0x01000000 | 0x6771);
    expect(keysymForChar('✓')).toBe(0x01002713);
    expect(keysymForChar('😀')).toBe(0x01000000 | 0x1f600);
    expect(keysymForChar('\n')).toBe(0xff0d);
    expect(keysymForChar('\x07')).toBeNull();
    expect(keysymForKey('keysym:0x1008ff13')).toBe(0x1008ff13);
    expect(keysymForKey('keysym:0x0')).toBeNull();
    expect(keysymForKey('NotAKey')).toBeNull();
  });

  it('paste chords are caught by keysym, however they are spelled', () => {
    for (const k of [['Ctrl', 'v'], ['Ctrl', 'V'], ['Ctrl', 'Shift', 'v'], ['Shift', 'Insert'], ['Ctrl', 'keysym:0x76'], ['keysym:0xffe4', 'v'], ['keysym:0x1008ff6d']]) {
      expect([k, isPasteChord(k)]).toEqual([k, true]);
    }
    for (const k of [['Ctrl', 'c'], ['v'], ['Shift', 'v'], ['Ctrl', 'Insert']]) expect([k, isPasteChord(k)]).toEqual([k, false]);
  });
});

describe('actions: strict, every limit at its edge and just past it', () => {
  it('unknown fields and actions, bad fractions', () => {
    expect(() => validateStep({ a: 'move', x: 0.5, y: 0.5, z: 1 })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'teleport' })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'move', x: 1.0001, y: 0 })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'move', x: Number.NaN, y: 0 })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'click', button: 'left', count: 3 })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'click', button: 'left', count: 1, x: 0.5 })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(validateStep({ a: 'move', x: 1, y: 0 })).toEqual({ a: 'move', x: 1, y: 0 });
    expect(() => validateStep(null)).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'capture' }, false)).toThrow(expect.objectContaining({ code: 'invalid_action' }));
  });

  it('text, waits, scrolls and chords', () => {
    expect(() => validateStep({ a: 'type', text: 'x'.repeat(LIMITS.textChars) })).not.toThrow();
    expect(() => validateStep({ a: 'type', text: 'x'.repeat(LIMITS.textChars + 1) })).toThrow(expect.objectContaining({ code: 'text_too_long' }));
    expect(() => validateStep({ a: 'type', text: '東'.repeat(LIMITS.textChars) })).not.toThrow();
    expect(() => validateStep({ a: 'wait', ms: LIMITS.waitMs })).not.toThrow();
    expect(() => validateStep({ a: 'wait', ms: LIMITS.waitMs + 1 })).toThrow(expect.objectContaining({ code: 'wait_too_long' }));
    expect(() => validateStep({ a: 'scroll', dx: 0, dy: LIMITS.scrollNotches })).not.toThrow();
    expect(() => validateStep({ a: 'scroll', dx: 0, dy: LIMITS.scrollNotches + 1 })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'scroll', dx: 0, dy: 0 })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'chord', keys: ['Ctrl', 'Alt', 'Shift', 'Meta', 'a'] })).not.toThrow();
    expect(() => validateStep({ a: 'chord', keys: ['Ctrl', 'Alt', 'Shift', 'Meta', 'a', 'b'] })).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateStep({ a: 'chord', keys: ['Ctrl', 'Nope'] })).toThrow(expect.objectContaining({ code: 'key_unknown' }));
    expect(() => validateStep({ a: 'key', key: 'Nope' })).toThrow(expect.objectContaining({ code: 'key_unknown' }));
  });

  it('paste is refused in validation: chords, the paste key and the middle button', () => {
    expect(() => validateStep({ a: 'chord', keys: ['Ctrl', 'v'] })).toThrow(expect.objectContaining({ code: 'paste_refused' }));
    expect(() => validateStep({ a: 'key', key: 'keysym:0x1008ff6d' })).toThrow(expect.objectContaining({ code: 'paste_refused' }));
    expect(() => validateStep({ a: 'click', button: 'middle', count: 1 })).toThrow(expect.objectContaining({ code: 'paste_refused' }));
    expect(() => validateStep({ a: 'down', button: 'middle' })).toThrow(expect.objectContaining({ code: 'paste_refused' }));
  });

  it('a batch: its step count and total waits, checked before anything runs', () => {
    expect(validateBatch(new Array(LIMITS.batchSteps).fill({ a: 'wait', ms: 0 }))).toHaveLength(LIMITS.batchSteps);
    expect(() => validateBatch(new Array(LIMITS.batchSteps + 1).fill({ a: 'wait', ms: 0 }))).toThrow(expect.objectContaining({ code: 'batch_too_long' }));
    expect(() => validateBatch([{ a: 'wait', ms: 10_000 }, { a: 'wait', ms: 10_000 }, { a: 'wait', ms: 10_000 }])).not.toThrow();
    expect(() => validateBatch([{ a: 'wait', ms: 10_000 }, { a: 'wait', ms: 10_000 }, { a: 'wait', ms: 10_000 }, { a: 'wait', ms: 1 }])).toThrow(expect.objectContaining({ code: 'wait_too_long' }));
    expect(() => validateBatch([])).toThrow(expect.objectContaining({ code: 'invalid_action' }));
    expect(() => validateBatch([{ a: 'wait', ms: 1 }, { a: 'nope' }])).toThrow(expect.objectContaining({ code: 'invalid_action', details: expect.objectContaining({ index: 1 }) }));
  });
});

describe('policies', () => {
  const win = { id: '0x1', pid: 10, className: 'Blender', instance: 'blender', title: 'Untitled', x: 0, y: 0, width: 10, height: 10, viewable: true };
  const act = { kind: 'act' as const, window: win, action: { a: 'type' as const, text: 'abc' } };

  it('allowAll and allowlist', async () => {
    expect(await allowAll.check(act)).toEqual({ allow: true });
    expect(await allowlist({ classes: ['Blender'] }).check(act)).toEqual({ allow: true });
    expect(await allowlist({ pids: [10] }).check(act)).toEqual({ allow: true });
    expect(await allowlist({ classes: ['KiCad'] }).check(act)).toMatchObject({ allow: false, code: 'not_allowlisted' });
  });

  it('rateLimit counts actions and characters over a sliding second; captures are free', async () => {
    let t = 1000;
    const p = rateLimit({ actionsPerSecond: 2, charsPerSecond: 5, now: () => t });
    expect(await p.check(act)).toEqual({ allow: true });
    expect(await p.check({ ...act, action: { a: 'type', text: 'abc' } })).toMatchObject({ allow: false, code: 'rate_limited' });
    expect(await p.check({ kind: 'see', window: win })).toEqual({ allow: true });
    expect(await p.check({ ...act, action: { a: 'move', x: 0, y: 0 } })).toEqual({ allow: true });
    expect(await p.check({ ...act, action: { a: 'move', x: 0, y: 0 } })).toMatchObject({ allow: false });
    t += 1000;
    expect(await p.check(act)).toEqual({ allow: true });
  });

  it('combine: the first deny wins', async () => {
    const deny = { check: () => ({ allow: false as const, code: 'gate', message: 'no' }) };
    expect(await combine(allowAll, deny, allowlist({ classes: [] })).check(act)).toMatchObject({ code: 'gate' });
  });
});

describe('images', () => {
  it('toRgb: 32, 24 and 16 bpp, both byte orders, with a scanline pad', () => {
    // One red pixel and one blue pixel, 32 bpp LSB (B G R X), stride padded to 12.
    const lsb = Buffer.from([0, 0, 255, 0, 255, 0, 0, 0, 9, 9, 9, 9]);
    const masks = { redMask: 0xff0000, greenMask: 0xff00, blueMask: 0xff };
    expect([...toRgb(lsb, 2, 1, { bitsPerPixel: 32, stride: 12, byteOrder: 'lsb', ...masks })]).toEqual([255, 0, 0, 0, 0, 255]);
    const msb = Buffer.from([0, 255, 0, 0, 0, 0, 0, 255]);
    expect([...toRgb(msb, 2, 1, { bitsPerPixel: 32, stride: 8, byteOrder: 'msb', ...masks })]).toEqual([255, 0, 0, 0, 0, 255]);
    const b24 = Buffer.from([0, 0, 255, 255, 0, 0]);
    expect([...toRgb(b24, 2, 1, { bitsPerPixel: 24, stride: 6, byteOrder: 'lsb', ...masks })]).toEqual([255, 0, 0, 0, 0, 255]);
    // 565: pure red 0xf800, pure blue 0x001f.
    const b16 = Buffer.from([0x00, 0xf8, 0x1f, 0x00]);
    expect([...toRgb(b16, 2, 1, { bitsPerPixel: 16, stride: 4, byteOrder: 'lsb', redMask: 0xf800, greenMask: 0x07e0, blueMask: 0x1f })]).toEqual([255, 0, 0, 0, 0, 255]);
    expect(() => toRgb(Buffer.alloc(4), 2, 1, { bitsPerPixel: 32, stride: 8, byteOrder: 'lsb', ...masks })).toThrow(RangeError);
  });

  it('encodePng round-trips exactly', () => {
    const w = 37;
    const h = 11;
    const rgb = Buffer.alloc(w * h * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = (i * 37) & 0xff;
    const back = decodePng(encodePng(rgb, w, h));
    expect([back.width, back.height]).toEqual([w, h]);
    expect(back.rgb.equals(rgb)).toBe(true);
  });

  it('scaleRgb: box average down, never up', () => {
    const rgb = Buffer.from([0, 0, 0, 255, 255, 255, 0, 0, 0, 255, 255, 255]); // 2×2 checker
    const s = scaleRgb(rgb, 2, 2, 1);
    expect([s.width, s.height, [...s.rgb]]).toEqual([1, 1, [128, 128, 128]]);
    expect(scaleRgb(rgb, 2, 2, 100).scale).toBe(1);
  });
});
