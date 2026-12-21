// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { allowlist, ComputerUse } from '../../src/index.js';
import { XConnection } from '../../src/x11/connection.js';
import { getKeyboardMapping, queryKeymap, queryPointer } from '../../src/x11/requests.js';
import { startTestApp, type TestApp, until } from '../helpers/testapp.js';
import { hasXvfb, startXvfb, type Xvfb } from '../helpers/xvfb.js';

/* Nothing is left behind: no key or button down, no keycode left borrowed, on every way out, including a chord
 * of borrowed keys, a window that dies mid-chord, and a display that stops answering. And the policy always sees
 * the window as it is at that step. */

const run = hasXvfb() ? describe : describe.skip;

run('every way out leaves nothing behind', () => {
  let x: Xvfb;
  let cu: ComputerUse | undefined;
  let app: TestApp | undefined;
  let probe: XConnection;
  let keymapBefore: number[];

  beforeAll(async () => {
    x = await startXvfb();
    // A separate client that watches the display's state, as another app would.
    probe = await XConnection.open({ display: x.display });
    keymapBefore = (await getKeyboardMapping(probe, probe.setup.minKeycode, probe.setup.maxKeycode - probe.setup.minKeycode + 1)).keysyms;
  });
  afterAll(async () => {
    probe.close();
    await x?.stop();
  });
  afterEach(async () => {
    await cu?.close();
    app?.close();
    cu = undefined;
    app = undefined;
  });

  const nothingLeft = async (): Promise<void> => {
    const map = await getKeyboardMapping(probe, probe.setup.minKeycode, probe.setup.maxKeycode - probe.setup.minKeycode + 1);
    expect(map.keysyms).toEqual(keymapBefore);
    expect([...(await queryKeymap(probe))]).toEqual([]);
    expect((await queryPointer(probe, probe.screen.root)).mask & 0x1f00).toBe(0);
  };

  it('a chord of two keys that are not on the keyboard: both arrive, both are released, the map is put back (Sam 1)', async () => {
    app = await startTestApp(x.display);
    cu = await ComputerUse.connect({ display: x.display });
    const h = await cu.attach(app.id);
    await h.act({ a: 'chord', keys: ['é', 'ü'] });
    await until(() => app!.events.filter((e) => e.type === 'key' && (e.text === 'é' || e.text === 'ü')).length === 2);
    await until(() => app!.events.filter((e) => e.type === 'keyup').length === 2);
    await nothingLeft();
  });

  it('a shifted key is sent with Shift: "A", "!", and Ctrl+A is Ctrl+Shift+a (Sam 2)', async () => {
    app = await startTestApp(x.display);
    cu = await ComputerUse.connect({ display: x.display });
    const h = await cu.attach(app.id);
    await h.act({ a: 'key', key: 'A' });
    await h.act({ a: 'key', key: '!' });
    await until(() => app!.text() === 'A!');
    await h.act({ a: 'chord', keys: ['Ctrl', 'A'] });
    await until(() => app!.events.some((e) => e.type === 'key' && e.text === 'A' && (e.state & 0x5) === 0x5));
    // An explicit Shift in the chord and a shifted key share Shift: it goes up once, at the end.
    await h.act({ a: 'chord', keys: ['Shift', '!'] });
    await until(() => app!.text() === 'A!!');
    await nothingLeft();
  });

  it('a type step keeps a held mouse button held: [down, type, move, up] is one drag (Sam 9)', async () => {
    app = await startTestApp(x.display);
    cu = await ComputerUse.connect({ display: x.display, charDelayMs: 1 });
    const h = await cu.attach(app.id);
    const r = await h.batch([{ a: 'down', button: 'left', x: 0.2, y: 0.2 }, { a: 'type', text: 'ab' }, { a: 'move', x: 0.8, y: 0.8 }, { a: 'up', button: 'left' }]);
    expect(r.ok).toBe(true);
    await until(() => app!.events.some((e) => e.type === 'buttonup'));
    const ups = app.events.filter((e) => e.type === 'buttonup');
    expect(ups).toHaveLength(1);
    expect([ups[0]!.x, ups[0]!.y]).toEqual([320, 240]);
    const lastKey = app.events.map((e) => e.type).lastIndexOf('key');
    expect(app.events.findIndex((e) => e.type === 'buttonup')).toBeGreaterThan(lastKey);
    await nothingLeft();
  });

  it('the window is destroyed between a key-down and its key-up: nothing stays down, no keycode stays borrowed (Frank 4)', async () => {
    app = await startTestApp(x.display, { destroyOnKey: true });
    cu = await ComputerUse.connect({ display: x.display });
    const h = await cu.attach(app.id);
    // Ctrl goes down, the app dies on it, then é (borrowed) goes down or finds the window gone.
    const r = await h.batch([{ a: 'chord', keys: ['Ctrl', 'é'] }, { a: 'key', key: 'a' }]);
    expect(r.steps[1]!.status === 'skipped' || r.steps[1]!.error?.code === 'window_gone').toBe(true);
    await nothingLeft();
  });

  it('the policy sees the window at each step: a title that changes mid-batch is denied, for act and see (Frank 6)', async () => {
    app = await startTestApp(x.display, { title: 'Doc A' });
    cu = await ComputerUse.connect({ display: x.display, policy: allowlist({ titles: ['Doc A'] }) });
    const h = await cu.attach(app.id);
    setTimeout(() => void app!.setTitle('Something else'), 100);
    const r = await h.batch([{ a: 'move', x: 0.1, y: 0.1 }, { a: 'wait', ms: 400 }, { a: 'move', x: 0.2, y: 0.2 }, { a: 'capture' }], { stopOnError: false });
    expect(r.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'error', 'error']);
    expect(r.steps[2]!.error).toMatchObject({ code: 'policy_denied', details: { policyCode: 'not_allowlisted' } });
    expect(r.steps[3]!.error).toMatchObject({ code: 'policy_denied' });
  });

  it('a display that stops answering (another client GrabServer): the step times out, the connection closes, and after the grab nothing is left down (Frank 3)', async () => {
    app = await startTestApp(x.display);
    cu = await ComputerUse.connect({ display: x.display, timeoutMs: 400 });
    const h = await cu.attach(app.id);
    const grabber = await XConnection.open({ display: x.display });
    const t0 = Date.now();
    const p = h.batch([{ a: 'down', button: 'left', x: 0.5, y: 0.5 }, { a: 'wait', ms: 300 }, { a: 'chord', keys: ['Ctrl', 'é'] }, { a: 'up', button: 'left' }]);
    setTimeout(() => void grabber.void(36, 0, Buffer.alloc(0)), 150); // GrabServer
    const r = await p;
    expect(Date.now() - t0).toBeLessThan(5000);
    // Whichever step meets the stall times out (the wait's closing round trip, or the chord); the rest are skipped.
    const failed = r.steps.findIndex((s) => s.status === 'error');
    expect(r.steps[0]!.status).toBe('ok');
    expect(r.steps[failed]!.error!.code).toBe('timeout');
    expect(r.steps.slice(failed + 1).every((s) => s.status === 'skipped')).toBe(true);
    // During the grab the button is still down: the release is written but not yet read.
    expect((await queryPointer(grabber, grabber.screen.root)).mask & 0x100).toBe(0x100);
    await grabber.void(37, 0, Buffer.alloc(0)); // UngrabServer
    await grabber.sync();
    grabber.close();
    await new Promise((res) => setTimeout(res, 300));
    await nothingLeft();
    // The connection is closed: further calls fail at once, they don't hang.
    await expect(h.act({ a: 'move', x: 0, y: 0 })).rejects.toMatchObject({ code: expect.stringMatching(/closed|timeout/) });
  }, 15_000);
});
