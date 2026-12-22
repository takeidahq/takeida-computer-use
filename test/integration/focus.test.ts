// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ComputerUse } from '../../src/index.js';
import { raiseWindow, setInputFocus } from '../../src/x11/requests.js';
import { startTestApp, type TestApp, until } from '../helpers/testapp.js';
import type { BatchResult } from '../../src/index.js';

/**
 * Under heavy load the other window can win every retry: the step then fails as focus_lost and nothing is sent, which
 * is the point (never sent blind). So a test asserts that, OR the whole input arrived; never that it always succeeds.
 */
const outcome = async (r: BatchResult, arrived: () => Promise<void>): Promise<void> => {
  const failed = r.steps.find((s) => s.status === 'error');
  if (failed !== undefined) expect(failed.error?.code).toBe('focus_lost');
  else await arrived();
};
import { hasXvfb, startXvfb, type Xvfb } from '../helpers/xvfb.js';

/* v0.2.1: input goes only to the attached window, whatever else opens on the display (a page's popup, say). Before
 * every step the window is raised and focused and both are CHECKED with the display held, and before every character
 * of a text too; a click lands on it even when another window was put on top. */

const run = hasXvfb() ? describe : describe.skip;

run('input stays on the attached window (v0.2.1)', () => {
  let x: Xvfb;
  let cu: ComputerUse;
  let head: TestApp;
  let thief: TestApp;
  let stealer: ReturnType<typeof setInterval> | null = null;

  beforeAll(async () => {
    x = await startXvfb();
  });
  afterAll(async () => {
    await x?.stop();
  });
  afterEach(async () => {
    if (stealer !== null) clearInterval(stealer);
    stealer = null;
    await cu?.close();
    head?.close();
    thief?.close();
  });

  it('a window that takes the focus on a timer while typing gets none of the keys; the attached window gets all of them', async () => {
    head = await startTestApp(x.display, { title: 'head', x: 50, y: 40, width: 400, height: 300 });
    // Another app over the same place, on its own connection, stealing the focus (and raising itself) every 3 ms.
    thief = await startTestApp(x.display, { title: 'popup', x: 50, y: 40, width: 400, height: 300 });
    stealer = setInterval(() => {
      void raiseWindow(thief.conn, thief.window).catch(() => undefined);
      void setInputFocus(thief.conn, thief.window).catch(() => undefined);
    }, 3);
    cu = await ComputerUse.connect({ display: x.display, charDelayMs: 2 });
    const h = await cu.attach(head.id);
    const text = 'the quick brown fox jumps over the lazy dog 0123456789';
    const r = await h.batch([{ a: 'type', text }]);
    await outcome(r, () => until(() => head.text() === text, 5000));
    // Not one key reached the window that kept taking the focus.
    expect(thief.events.filter((e) => e.type === 'key' || e.type === 'keyup')).toEqual([]);
  });

  it('keys and chords in a long batch, while another window takes the focus on a timer, all land on the attached window', async () => {
    head = await startTestApp(x.display, { title: 'head', x: 50, y: 40, width: 400, height: 300 });
    thief = await startTestApp(x.display, { title: 'popup', x: 50, y: 40, width: 400, height: 300 });
    stealer = setInterval(() => {
      void raiseWindow(thief.conn, thief.window).catch(() => undefined);
      void setInputFocus(thief.conn, thief.window).catch(() => undefined);
    }, 2);
    cu = await ComputerUse.connect({ display: x.display });
    const h = await cu.attach(head.id);
    const steps = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? ({ a: 'key', key: 'Enter' } as const) : ({ a: 'chord', keys: ['Ctrl', 'a'] } as const)));
    const r = await h.batch([...steps, { a: 'wait', ms: 20 }]);
    await outcome(r, () => until(() => head.events.filter((e) => e.type === 'key').length >= 60, 5000));
    expect(thief.events.filter((e) => e.type === 'key' || e.type === 'keyup')).toEqual([]);
  });

  it('clicks in a long batch, while another window keeps raising itself over the point, all land on the attached window', async () => {
    head = await startTestApp(x.display, { title: 'head', x: 50, y: 40, width: 400, height: 300 });
    // A popup over the head's middle, putting itself back on top every 2 ms.
    thief = await startTestApp(x.display, { title: 'popup', x: 150, y: 115, width: 200, height: 150 });
    stealer = setInterval(() => void raiseWindow(thief.conn, thief.window).catch(() => undefined), 2);
    cu = await ComputerUse.connect({ display: x.display, pointerSettleMs: 0 });
    const h = await cu.attach(head.id);
    const clicks = Array.from({ length: 30 }, () => ({ a: 'click', button: 'left', count: 1, x: 0.5, y: 0.5 }) as const);
    const r = await h.batch([...clicks, { a: 'wait', ms: 20 }]);
    await outcome(r, () => until(() => head.events.filter((e) => e.type === 'button' && e.x === 200 && e.y === 150).length === 30, 5000));
    expect(thief.events.filter((e) => e.type === 'button' || e.type === 'buttonup')).toEqual([]);
  });

  it('the focus at PointerRoot (no window has it) is taken back, never read as "window gone": the whole text arrives and the handle lives on (Geen on #11)', async () => {
    head = await startTestApp(x.display, { title: 'head', x: 50, y: 40, width: 400, height: 300 });
    thief = await startTestApp(x.display, { title: 'other', x: 600, y: 400, width: 100, height: 100 });
    cu = await ComputerUse.connect({ display: x.display, charDelayMs: 2 });
    const h = await cu.attach(head.id);
    // PointerRoot (1) as the focus, set by another client, before and during the text.
    await setInputFocus(thief.conn, 1);
    await thief.conn.sync();
    stealer = setInterval(() => void setInputFocus(thief.conn, 1).catch(() => undefined), 3);
    const r = await h.batch([{ a: 'type', text: 'pointer root ok' }]);
    // The HIGH this guards: never "window gone". Under load the retries may still lose to the 3 ms reset: focus_lost.
    await outcome(r, () => until(() => head.text() === 'pointer root ok', 5000));
    if (stealer !== null) clearInterval(stealer);
    stealer = null;
    // Still attached: a second step works.
    const r2 = await h.batch([{ a: 'key', key: 'Enter' }]);
    expect(r2.ok).toBe(true);
  });
});
