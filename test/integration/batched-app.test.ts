// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ComputerUse } from '../../src/index.js';
import { XConnection } from '../../src/x11/connection.js';
import { getKeyboardMapping } from '../../src/x11/requests.js';
import { startTestApp, until } from '../helpers/testapp.js';
import { hasXvfb, startXvfb, type Xvfb } from '../helpers/xvfb.js';

/* Apps that read their events in batches (Blender does, once a frame): a character typed through a borrowed
 * keycode must still reach them, so the code stays borrowed until they have read it. */

const run = hasXvfb() ? describe : describe.skip;

run('an app that reads its events in batches (like Blender)', () => {
  let x: Xvfb;
  let probe: XConnection;
  const keymap = async (): Promise<number[]> => (await getKeyboardMapping(probe, probe.setup.minKeycode, probe.setup.maxKeycode - probe.setup.minKeycode + 1)).keysyms;
  beforeAll(async () => {
    x = await startXvfb();
    // Another client, reading the display's keymap as any app would.
    probe = await XConnection.open({ display: x.display });
  });
  afterAll(async () => {
    probe.close();
    await x?.stop();
  });

  it('gets every character typed, including ones not on the keyboard: "Würfel✓"', async () => {
    const app = await startTestApp(x.display, { batchReadMs: 100 });
    const cu = await ComputerUse.connect({ display: x.display, charDelayMs: 2 });
    const h = await cu.attach(app.id);
    const before = await keymap();
    const r = await h.batch([{ a: 'type', text: 'Würfel✓' }]);
    expect(r.ok).toBe(true);
    // Once the batch has resolved, every borrowed keycode is back (Frank on #5): the success path restores too.
    expect(await keymap()).toEqual(before);
    // Two characters went through a borrowed keycode: the caller is told, so it can check the app got them.
    expect(r.steps[0]!.remapped).toBe(2);
    await until(() => app.text().length >= 7, 3000).catch(() => undefined);
    expect(app.text()).toBe('Würfel✓');
    await cu.close();
    app.close();
  });

  it('a chord with a borrowed key reaches it too, and a plain key reports remapped 0', async () => {
    const app = await startTestApp(x.display, { batchReadMs: 100 });
    const cu = await ComputerUse.connect({ display: x.display });
    const h = await cu.attach(app.id);
    const before = await keymap();
    const r = await h.batch([{ a: 'key', key: 'é' }, { a: 'key', key: 'a' }]);
    expect(r.steps.map((s) => s.remapped)).toEqual([1, 0]);
    expect(await keymap()).toEqual(before);
    const c = await h.batch([{ a: 'chord', keys: ['Ctrl', 'ü'] }]);
    expect(c.steps[0]!.remapped).toBe(1);
    expect(await keymap()).toEqual(before);
    await until(() => app.text() === 'éa', 3000);
    await until(() => app.events.some((e) => e.type === 'key' && e.text === 'ü' && (e.state & 4) === 4), 3000);
    await cu.close();
    app.close();
  });

  it('more characters off the keyboard than there are spare keycodes, typed over two steps: all arrive, and the map is back after (Sam on #5)', async () => {
    const app = await startTestApp(x.display, { batchReadMs: 50 });
    const cu = await ComputerUse.connect({ display: x.display, charDelayMs: 1, remapHoldMs: 100 });
    const h = await cu.attach(app.id);
    const before = await keymap();
    const spares = before.length; // an upper bound; the real spare count is smaller
    // Distinct CJK characters, more than any display has spare keycodes, over two type steps in one batch.
    const text = Array.from({ length: Math.min(300, spares) }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    const half = Math.floor([...text].length / 2);
    const r = await h.batch([{ a: 'type', text: [...text].slice(0, half).join('') }, { a: 'type', text: [...text].slice(half).join('') }]);
    expect(r.ok).toBe(true);
    await until(() => app.text() === text, 20_000);
    expect(await keymap()).toEqual(before);
    await cu.close();
    app.close();
  }, 60_000);

  it('a click at a new spot: the pointer arrives, then a settle, then the press (Gabe, finding 2)', async () => {
    const app = await startTestApp(x.display);
    const cu = await ComputerUse.connect({ display: x.display, pointerSettleMs: 80 });
    const h = await cu.attach(app.id);
    await h.act({ a: 'click', button: 'left', count: 1, x: 0.3, y: 0.3 });
    await until(() => app.events.some((e) => e.type === 'button'));
    const press = app.events.find((e) => e.type === 'button')!;
    const motion = app.events.filter((e) => e.type === 'motion' && e.time <= press.time).at(-1)!;
    expect([motion.x, motion.y]).toEqual([press.x, press.y]);
    expect(press.time - motion.time).toBeGreaterThanOrEqual(75);
    await cu.close();
    app.close();
  });
});
