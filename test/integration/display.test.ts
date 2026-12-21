// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ComputerUse } from '../../src/index.js';
import { internAtom, OP } from '../../src/x11/requests.js';
import { Writer } from '../../src/x11/wire.js';
import { startTestApp, until } from '../helpers/testapp.js';
import { hasXvfb, startXvfb, xauthEntry, type Xvfb } from '../helpers/xvfb.js';
import { decodePng } from '../helpers/png.js';

const run = hasXvfb() ? describe : describe.skip;

run('displays, auth and isolation', () => {
  it('a server that requires auth: the right cookie connects; a wrong or missing one is auth_failed', async () => {
    const x = await startXvfb({ auth: true });
    try {
      const ok = await ComputerUse.connect({ display: x.display, xauthority: x.xauthority! });
      await ok.close();
      const dir = mkdtempSync(join(tmpdir(), 'cu-auth-'));
      const wrong = join(dir, 'wrong');
      writeFileSync(wrong, xauthEntry(x.number, randomBytes(16)));
      const e1 = await ComputerUse.connect({ display: x.display, xauthority: wrong }).catch((e: unknown) => e);
      expect(e1).toMatchObject({ code: 'auth_failed' });
      // The cookie is never in what comes back.
      expect(JSON.stringify(e1) + String((e1 as Error).message)).not.toMatch(/[0-9a-f]{32}/);
      const e2 = await ComputerUse.connect({ display: x.display }).catch((e: unknown) => e);
      expect(e2).toMatchObject({ code: 'auth_failed' });
    } finally {
      await x.stop();
    }
  });

  it('display_unreachable for a display with no server, and the environment is never read', async () => {
    const saved = process.env['DISPLAY'];
    process.env['DISPLAY'] = ':1';
    try {
      await expect(ComputerUse.connect({ display: ':999' })).rejects.toMatchObject({ code: 'display_unreachable' });
      await expect(ComputerUse.connect({ display: 'nonsense' })).rejects.toMatchObject({ code: 'display_unreachable' });
    } finally {
      if (saved === undefined) delete process.env['DISPLAY'];
      else process.env['DISPLAY'] = saved;
    }
  });

  it('two displays at once: input to A never arrives at B', async () => {
    const a = await startXvfb();
    const b = await startXvfb();
    try {
      const appA = await startTestApp(a.display);
      const appB = await startTestApp(b.display);
      const cuA = await ComputerUse.connect({ display: a.display, charDelayMs: 1 });
      const cuB = await ComputerUse.connect({ display: b.display, charDelayMs: 1 });
      const hA = await cuA.attach(appA.id);
      await hA.batch([{ a: 'click', button: 'left', count: 1, x: 0.5, y: 0.5 }, { a: 'type', text: 'only A' }]);
      await until(() => appA.text() === 'only A');
      await new Promise((r) => setTimeout(r, 150));
      expect(appB.events.filter((e) => e.type === 'key' || e.type === 'button')).toEqual([]);
      await cuA.close();
      await cuB.close();
      appA.close();
      appB.close();
    } finally {
      await a.stop();
      await b.stop();
    }
  });
});

run('window managers, the screen edge, logging and large captures', () => {
  let x: Xvfb;
  beforeAll(async () => {
    x = await startXvfb({ size: '2048x1600x24' });
  });
  afterAll(async () => {
    await x?.stop();
  });

  it('with a window manager: windows come from _NET_CLIENT_LIST', async () => {
    const app = await startTestApp(x.display, { className: 'Managed' });
    const other = await startTestApp(x.display, { className: 'NotListed' });
    // A minimal EWMH stand-in: _NET_CLIENT_LIST on the root names only the first app.
    const conn = app.conn;
    const list = await internAtom(conn, '_NET_CLIENT_LIST');
    const v = Buffer.alloc(4);
    v.writeUInt32LE(app.window);
    await conn.void(OP.ChangeProperty, 0, new Writer().u32(conn.screen.root).u32(list).u32(33).u8(32).zero(3).u32(1).padded(v).concat());
    const cu = await ComputerUse.connect({ display: x.display });
    const ids = (await cu.listWindows()).map((w) => w.id);
    expect(ids).toEqual([app.id]);
    await conn.void(OP.ChangeProperty, 0, new Writer().u32(conn.screen.root).u32(list).u32(33).u8(32).zero(3).u32(0).concat());
    await conn.sync();
    await cu.close();
    app.close();
    other.close();
  });

  it('a window partly off the screen: input and capture use the same visible rectangle', async () => {
    // 1000 wide at x = -200: 800 pixels show. (0.5, 0.5) of the capture is where (0.5, 0.5) of a click lands.
    const app = await startTestApp(x.display, { x: -200, y: 100, width: 1000, height: 200 });
    const cu = await ComputerUse.connect({ display: x.display });
    const h = await cu.attach(app.id);
    const c = await h.capture({ maxLongSide: 4096 });
    expect([c.width, c.height]).toEqual([800, 200]);
    await h.act({ a: 'click', button: 'left', count: 1, x: 0.5, y: 0.5 });
    // Window x of the visible centre: 200 hidden + 400.
    await until(() => app.events.some((e) => e.type === 'button' && e.x === 600 && e.y === 100));
    await cu.close();
    app.close();
  });

  it('the logger, however verbose, never gets typed text or key names', async () => {
    const app = await startTestApp(x.display);
    const lines: string[] = [];
    const cu = await ComputerUse.connect({ display: x.display, charDelayMs: 1, logger: { debug: (f, m) => void lines.push(JSON.stringify({ ...f, m })) } });
    const h = await cu.attach(app.id);
    await h.batch([{ a: 'type', text: 'hunter2-secret' }, { a: 'chord', keys: ['Ctrl', 'Shift', 'F5'] }, { a: 'key', key: 'Escape' }]);
    expect(lines.length).toBeGreaterThan(0);
    const all = lines.join('\n');
    for (const s of ['hunter2', 'secret', 'F5', 'Escape', 'Ctrl']) expect(all).not.toContain(s);
    await cu.close();
    app.close();
  });

  it('a large window is captured in strips, every row right', async () => {
    const app = await startTestApp(x.display, { x: 0, y: 0, width: 2000, height: 1500 });
    const cu = await ComputerUse.connect({ display: x.display });
    const h = await cu.attach(app.id);
    const c = await h.capture({ maxLongSide: 4096 });
    expect([c.width, c.height]).toEqual([2000, 1500]);
    const img = decodePng(c.png);
    const px = (x0: number, y0: number): number[] => [...img.rgb.subarray((y0 * 2000 + x0) * 3, (y0 * 2000 + x0) * 3 + 3)];
    // 2000 × 4 bytes a row: a 4 MiB strip holds 524 rows, so rows 1499 and 749/750 come from later strips.
    expect([px(5, 5), px(1995, 5), px(5, 1499), px(1995, 1499), px(999, 749), px(1000, 750)]).toEqual([
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [255, 255, 255],
      [255, 0, 0],
      [255, 255, 255],
    ]);
    await cu.close();
    app.close();
  }, 20_000);
});
