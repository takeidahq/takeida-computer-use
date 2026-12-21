// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ComputerUse } from '../../src/index.js';
import type { XConnection } from '../../src/x11/connection.js';
import { getKeyboardMapping, queryKeymap, queryPointer } from '../../src/x11/requests.js';
import { QUADRANTS, startTestApp, type TestApp, until } from '../helpers/testapp.js';
import { decodePng } from '../helpers/png.js';
import { hasXvfb, startXvfb, type Xvfb } from '../helpers/xvfb.js';

/* Real input into a real X app on a private Xvfb: everything that needs a display. */

const run = hasXvfb() ? describe : describe.skip;

run('computer-use on a real X server', () => {
  let x: Xvfb;
  let cu: ComputerUse;
  let app: TestApp;

  beforeAll(async () => {
    x = await startXvfb();
  });
  afterAll(async () => {
    await x?.stop();
  });
  afterEach(async () => {
    await cu?.close();
    app?.close();
  });

  const setup = async (o: Parameters<typeof startTestApp>[1] = {}): Promise<void> => {
    app = await startTestApp(x.display, o);
    cu = await ComputerUse.connect({ display: x.display, charDelayMs: 2 });
  };

  it('lists the app window with its pid, class and title, with no window manager', async () => {
    await setup({ title: 'Héllo wörld', className: 'Blender', instance: 'blender', pid: 4242 });
    const wins = await cu.listWindows();
    const me = wins.find((w) => w.id === app.id);
    expect(me).toMatchObject({ pid: 4242, className: 'Blender', instance: 'blender', title: 'Héllo wörld', x: 50, y: 40, width: 400, height: 300, viewable: true });
  });

  it('waitForWindow finds a window that maps after the wait starts', async () => {
    cu = await ComputerUse.connect({ display: x.display });
    const waiting = cu.waitForWindow({ className: 'Late' }, { timeoutMs: 4000 });
    app = await startTestApp(x.display, { className: 'Late', mapDelayMs: 500 });
    const w = await waiting;
    expect(w.id).toBe(app.id);
  });

  it('waitForWindow gives window_not_found when nothing matches in time', async () => {
    await setup();
    await expect(cu.waitForWindow({ className: 'Nobody' }, { timeoutMs: 300 })).rejects.toMatchObject({ code: 'window_not_found' });
  });

  it('a click lands at the fraction of the window asked for, before and after a resize', async () => {
    await setup();
    const h = await cu.attach(app.id);
    for (const [fx, fy, px, py] of [
      [0, 0, 0, 0],
      [0.5, 0.5, 200, 150],
      [1, 1, 399, 299],
    ] as const) {
      await h.act({ a: 'click', button: 'left', count: 1, x: fx, y: fy });
      await until(() => app.events.some((e) => e.type === 'button' && e.x === px && e.y === py));
    }
    await app.resize(200, 100);
    await h.act({ a: 'click', button: 'right', count: 1, x: 0.5, y: 0.5 });
    await until(() => app.events.some((e) => e.type === 'button' && e.detail === 3 && e.x === 100 && e.y === 50));
  });

  it('double click, drag and scroll in all four directions', async () => {
    await setup();
    const h = await cu.attach(app.id);
    await h.act({ a: 'click', button: 'left', count: 2, x: 0.25, y: 0.25 });
    await until(() => app.events.filter((e) => e.type === 'button' && e.detail === 1).length === 2);
    const r = await h.batch([
      { a: 'down', button: 'left', x: 0.1, y: 0.1 },
      { a: 'move', x: 0.5, y: 0.5 },
      { a: 'up', button: 'left', x: 0.9, y: 0.9 },
      { a: 'scroll', dx: 0, dy: -2 },
      { a: 'scroll', dx: 0, dy: 3 },
      { a: 'scroll', dx: -1, dy: 0 },
      { a: 'scroll', dx: 1, dy: 0 },
    ]);
    expect(r.ok).toBe(true);
    await until(() => app.events.some((e) => e.type === 'buttonup' && e.detail === 1 && e.x === 360 && e.y === 270));
    const wheel = (n: number): number => app.events.filter((e) => e.type === 'button' && e.detail === n).length;
    await until(() => wheel(7) === 1);
    expect([wheel(4), wheel(5), wheel(6), wheel(7)]).toEqual([2, 3, 1, 1]);
  });

  it('a key with modifiers and a chord arrive with their modifier state', async () => {
    await setup();
    const h = await cu.attach(app.id);
    await h.act({ a: 'chord', keys: ['Ctrl', 'Shift', 't'] });
    await until(() => app.events.some((e) => e.type === 'key' && (e.text === 't' || e.text === 'T') && (e.state & 0x5) === 0x5));
    await h.act({ a: 'key', key: 'Enter' });
    await until(() => app.events.some((e) => e.type === 'key' && e.text === '\n'));
  });

  it('types Unicode text exactly, including characters not on the keyboard, and puts the keyboard map back', async () => {
    await setup();
    const before = await getKeyboardMapping((cu as unknown as { backend: { conn: XConnection } }).backend.conn, 8, 248);
    const h = await cu.attach(app.id);
    await h.act({ a: 'type', text: 'héllo 東京 ✓ Ok!' });
    await until(() => app.text() === 'héllo 東京 ✓ Ok!', 5000);
    const after = await getKeyboardMapping((cu as unknown as { backend: { conn: XConnection } }).backend.conn, 8, 248);
    expect(after.keysyms).toEqual(before.keysyms);
  });

  it('an abort mid-type stops, leaves no key down, and puts the keyboard map back ', async () => {
    await setup();
    const conn = (cu as unknown as { backend: { conn: XConnection } }).backend.conn;
    const before = await getKeyboardMapping(conn, 8, 248);
    const h = await cu.attach(app.id);
    const ac = new AbortController();
    const p = h.batch([{ a: 'type', text: '東京東京東京東京東京東京東京東京東京東京' }], { signal: ac.signal });
    setTimeout(() => ac.abort(), 40);
    const r = await p;
    expect(r.steps[0]!.status).toBe('aborted');
    expect((await getKeyboardMapping(conn, 8, 248)).keysyms).toEqual(before.keysyms);
    expect((await queryKeymap(conn)).size).toBe(0);
  });

  it('captures the window as a person sees it, scaled and unscaled', async () => {
    await setup();
    const h = await cu.attach(app.id);
    const full = await h.capture({ maxLongSide: 4096 });
    expect([full.width, full.height, full.scale]).toEqual([400, 300, 1]);
    const img = decodePng(full.png);
    const px = (x0: number, y0: number): number[] => [...img.rgb.subarray((y0 * img.width + x0) * 3, (y0 * img.width + x0) * 3 + 3)];
    expect([px(10, 10), px(390, 10), px(10, 290), px(390, 290)]).toEqual(QUADRANTS.map((q) => [...q]));
    const small = await h.capture({ maxLongSide: 100 });
    expect([small.width, small.height]).toEqual([100, 75]);
    const s = decodePng(small.png);
    expect([...s.rgb.subarray(0, 3)]).toEqual([0xff, 0, 0]);
  });

  it('a capture with a grid: lines at the labelled fractions, and a click at a crossing lands on it', async () => {
    await setup();
    const h = await cu.attach(app.id);
    const c = await h.capture({ maxLongSide: 4096, grid: { step: 0.25 } });
    expect(c.grid).toEqual({ step: 0.25 });
    const img = decodePng(c.png);
    const at = (x0: number, y0: number): number[] => [...img.rgb.subarray((y0 * img.width + x0) * 3, (y0 * img.width + x0) * 3 + 3)];
    // In the white quadrant, away from the labels: the 0.75 lines cross at (300, 225) of the 400×300 window.
    expect(at(300, 260)).toEqual([230, 0, 0]);
    expect(at(350, 225)).toEqual([230, 0, 0]);
    expect(at(301, 260)).toEqual([255, 255, 255]);
    // A clean capture has no grid.
    const clean = decodePng((await h.capture({ maxLongSide: 4096 })).png);
    expect([...clean.rgb.subarray((260 * 400 + 300) * 3, (260 * 400 + 300) * 3 + 3)]).toEqual([255, 255, 255]);
    // Click exactly what the grid says: (0.75, 0.75).
    await h.act({ a: 'click', button: 'left', count: 1, x: 0.75, y: 0.75 });
    await until(() => app.events.some((e) => e.type === 'button' && e.x === 300 && e.y === 225));
  });

  it('window_gone when the window is destroyed mid-batch, and nothing stays pressed', async () => {
    await setup();
    const conn = (cu as unknown as { backend: { conn: XConnection } }).backend.conn;
    const h = await cu.attach(app.id);
    const p = h.batch([{ a: 'down', button: 'left', x: 0.5, y: 0.5 }, { a: 'wait', ms: 300 }, { a: 'click', button: 'left', count: 1 }, { a: 'key', key: 'a' }], { stopOnError: false });
    setTimeout(() => void app.destroy(), 100);
    const r = await p;
    expect(r.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'error', 'error']);
    expect(r.steps[2]!.error!.code).toBe('window_gone');
    const ptr = await queryPointer(conn, conn.screen.root);
    expect(ptr.mask & 0x1f00).toBe(0);
    expect((await queryKeymap(conn)).size).toBe(0);
  });

  it('a policy deny sends nothing to the window, and its words reach the caller unchanged', async () => {
    app = await startTestApp(x.display);
    cu = await ComputerUse.connect({
      display: x.display,
      policy: { check: (req) => (req.kind === 'act' && req.action.a === 'type' ? { allow: false, code: 'person_has_control', message: 'Someone else has control of this window. Wait for them to hand back, or revoke control.', details: { holder: 'someone' } } : { allow: true }) },
    });
    const h = await cu.attach(app.id);
    const r = await h.batch([{ a: 'click', button: 'left', count: 1, x: 0.5, y: 0.5 }, { a: 'type', text: 'secret' }, { a: 'key', key: 'a' }]);
    expect(r.steps.map((s) => s.status)).toEqual(['ok', 'error', 'skipped']);
    expect(r.steps[1]!.error).toMatchObject({ code: 'policy_denied', message: 'Someone else has control of this window. Wait for them to hand back, or revoke control.', details: { policyCode: 'person_has_control', holder: 'someone' } });
    await new Promise((res) => setTimeout(res, 100));
    expect(app.events.filter((e) => e.type === 'key')).toEqual([]);
  });

  it('paste is refused before anything is sent', async () => {
    await setup();
    const h = await cu.attach(app.id);
    await expect(h.act({ a: 'chord', keys: ['Ctrl', 'v'] })).rejects.toMatchObject({ code: 'paste_refused' });
    await expect(h.act({ a: 'click', button: 'middle', count: 1 })).rejects.toMatchObject({ code: 'paste_refused' });
    await expect(h.act({ a: 'chord', keys: ['Shift', 'Insert'] })).rejects.toMatchObject({ code: 'paste_refused' });
    await new Promise((res) => setTimeout(res, 100));
    expect(app.events.filter((e) => e.type === 'key' || e.type === 'button')).toEqual([]);
  });
});
