// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { XConnection, type XEvent } from '../../src/x11/connection.js';
import { EVENT, getKeyboardMapping, internAtom, type KeyboardMapping, MASK, OP } from '../../src/x11/requests.js';
import { Writer } from '../../src/x11/wire.js';

/* A tiny X app for the tests, on its own connection (as a real app would be): a window with a title, a class and
 * a pid, painted in four known colours, that records every input event it receives. Keys are translated with the
 * keyboard map as it was when each key arrived (it re-reads the map on every MappingNotify), so typed text can be
 * checked exactly, including characters typed through a borrowed keycode. */

export interface Got {
  readonly type: 'key' | 'keyup' | 'button' | 'buttonup' | 'motion' | 'focus';
  readonly detail: number;
  readonly x: number;
  readonly y: number;
  readonly state: number;
  /** The server's time for the event, in ms. */
  readonly time: number;
  /** For keys: the character, or a name like "Return". */
  readonly text?: string;
}

/** The four quadrants, top-left, top-right, bottom-left, bottom-right. */
export const QUADRANTS = [
  [0xff, 0x00, 0x00],
  [0x00, 0xff, 0x00],
  [0x00, 0x00, 0xff],
  [0xff, 0xff, 0xff],
] as const;

export interface TestApp {
  readonly window: number;
  readonly id: string;
  readonly events: Got[];
  readonly conn: XConnection;
  text(): string;
  resize(width: number, height: number): Promise<void>;
  setTitle(title: string): Promise<void>;
  destroy(): Promise<void>;
  close(): void;
}

const keysymText = (sym: number): string | undefined => {
  if (sym === 0xff0d) return '\n';
  if (sym === 0xff09) return '\t';
  if (sym >= 0x20 && sym <= 0xff) return String.fromCharCode(sym);
  if ((sym & 0xff000000) === 0x01000000) return String.fromCodePoint(sym & 0x00ffffff);
  return undefined;
};

export async function startTestApp(display: string, opts: { title?: string; className?: string; instance?: string; pid?: number; x?: number; y?: number; width?: number; height?: number; mapDelayMs?: number; xauthority?: string; destroyOnKey?: boolean; batchReadMs?: number } = {}): Promise<TestApp> {
  const conn = await XConnection.open({ display, ...(opts.xauthority !== undefined ? { xauthority: opts.xauthority } : {}) });
  const root = conn.screen.root;
  const w = conn.allocId();
  const width = opts.width ?? 400;
  const height = opts.height ?? 300;
  const mask = MASK.KeyPress | MASK.KeyRelease | MASK.ButtonPress | MASK.ButtonRelease | MASK.PointerMotion | MASK.Exposure | MASK.StructureNotify | MASK.FocusChange;
  // CreateWindow: back-pixel (black) and the event mask.
  await conn.void(
    OP.CreateWindow,
    0,
    new Writer().u32(w).u32(root).i16(opts.x ?? 50).i16(opts.y ?? 40).u16(width).u16(height).u16(0).u16(1).u32(0).u32(0x2 | 0x800).u32(0).u32(mask).concat(),
  );
  const prop = async (name: number, type: number, format: 8 | 32, data: Buffer): Promise<void> => {
    const units = format === 8 ? data.length : data.length / 4;
    await conn.void(OP.ChangeProperty, 0, new Writer().u32(w).u32(name).u32(type).u8(format).zero(3).u32(units).padded(data).concat());
  };
  const utf8 = await internAtom(conn, 'UTF8_STRING');
  await prop(39, 31, 8, Buffer.from(opts.title ?? 'test app', 'latin1')); // WM_NAME, STRING
  await prop(await internAtom(conn, '_NET_WM_NAME'), utf8, 8, Buffer.from(opts.title ?? 'test app', 'utf8'));
  await prop(67, 31, 8, Buffer.from(`${opts.instance ?? 'cutest'}\0${opts.className ?? 'CuTest'}\0`, 'latin1')); // WM_CLASS
  const pid = Buffer.alloc(4);
  pid.writeUInt32LE(opts.pid ?? process.pid);
  await prop(await internAtom(conn, '_NET_WM_PID'), 6, 32, pid); // CARDINAL

  const events: Got[] = [];
  let map: KeyboardMapping = await getKeyboardMapping(conn, conn.setup.minKeycode, conn.setup.maxKeycode - conn.setup.minKeycode + 1);
  let chain: Promise<void> = Promise.resolve();
  const paint = async (): Promise<void> => {
    const hw = Math.floor(width / 2);
    const hh = Math.floor(height / 2);
    const rects = [
      [0, 0, hw, hh],
      [hw, 0, width - hw, hh],
      [0, hh, hw, height - hh],
      [hw, hh, width - hw, height - hh],
    ];
    for (let i = 0; i < 4; i++) {
      const [r, g, b] = QUADRANTS[i]!;
      const gc = conn.allocId();
      await conn.void(OP.CreateGC, 0, new Writer().u32(gc).u32(w).u32(0x4).u32((r << 16) | (g << 8) | b).concat());
      const [x, y, rw, rh] = rects[i]!;
      await conn.void(OP.PolyFillRectangle, 0, new Writer().u32(w).u32(gc).i16(x!).i16(y!).u16(rw!).u16(rh!).concat());
    }
    await conn.sync();
  };
  let mapped!: () => void;
  const isMapped = new Promise<void>((r) => (mapped = r));
  const handle = (ev: XEvent): void => {
    const b = ev.reader.buf;
    chain = chain.then(async () => {
      if (ev.code === EVENT.MappingNotify) {
        if (opts.batchReadMs === undefined) map = await getKeyboardMapping(conn, conn.setup.minKeycode, conn.setup.maxKeycode - conn.setup.minKeycode + 1);
        return;
      }
      if (ev.code === EVENT.MapNotify && b.readUInt32LE(8) === w) {
        await paint();
        mapped();
        return;
      }
      if (ev.code === EVENT.Expose) return paint();
      const kinds: Readonly<Record<number, Got['type']>> = { [EVENT.KeyPress]: 'key', [EVENT.KeyRelease]: 'keyup', [EVENT.ButtonPress]: 'button', [EVENT.ButtonRelease]: 'buttonup', [EVENT.MotionNotify]: 'motion', [EVENT.FocusIn]: 'focus' };
      const kind = kinds[ev.code];
      if (kind === undefined) return;
      const detail = b.readUInt8(1);
      const state = kind === 'focus' ? 0 : b.readUInt16LE(28);
      const got: Got = { type: kind, detail, x: kind === 'focus' ? 0 : b.readInt16LE(24), y: kind === 'focus' ? 0 : b.readInt16LE(26), state, time: kind === 'focus' ? 0 : b.readUInt32LE(4) };
      if (kind === 'key' && opts.destroyOnKey === true) {
        // Gone the moment a key goes down: between the key-down and its key-up.
        await conn.void(OP.DestroyWindow, 0, new Writer().u32(w).concat());
      }
      if (kind === 'key') {
        const i = (detail - map.firstKeycode) * map.perKeycode;
        const shifted = (state & 1) !== 0;
        let sym = map.keysyms[i + (shifted ? 1 : 0)] ?? 0;
        if (sym === 0 && shifted) {
          const lower = map.keysyms[i] ?? 0;
          sym = lower >= 0x61 && lower <= 0x7a ? lower - 0x20 : lower;
        }
        const text = keysymText(sym);
        events.push(text === undefined ? got : { ...got, text });
        return;
      }
      events.push(got);
    }).catch(() => undefined); // after close, the app's own reads fail: that's expected
  };
  if (opts.batchReadMs === undefined) {
    conn.onEvent(handle);
  } else {
    // Like Blender: events wait in a queue, and every batchReadMs the app reads them all at once. Reading a
    // MappingNotify refreshes the keymap from the server as it is NOW (Xlib does this while reading), before any
    // key in the batch is translated: so a keycode borrowed and already put back translates to nothing.
    const queued: XEvent[] = [];
    conn.onEvent((ev) => void queued.push(ev));
    const tick = setInterval(() => {
      if (queued.length === 0) return;
      const batch = queued.splice(0);
      const refresh = batch.some((e) => e.code === EVENT.MappingNotify);
      chain = chain.then(async () => {
        if (refresh) map = await getKeyboardMapping(conn, conn.setup.minKeycode, conn.setup.maxKeycode - conn.setup.minKeycode + 1);
      }).catch(() => undefined);
      for (const e of batch) handle(e);
    }, opts.batchReadMs);
    tick.unref?.();
    conn.onClose(() => clearInterval(tick));
  }
  if (opts.mapDelayMs !== undefined) {
    setTimeout(() => void conn.void(OP.MapWindow, 0, new Writer().u32(w).concat()), opts.mapDelayMs);
  } else {
    await conn.void(OP.MapWindow, 0, new Writer().u32(w).concat());
    await isMapped;
  }
  return {
    window: w,
    id: `0x${w.toString(16)}`,
    events,
    conn,
    text: () => events.filter((e) => e.type === 'key' && e.text !== undefined && !(e.state & 4)).map((e) => e.text).join(''),
    async resize(nw, nh) {
      await conn.void(OP.ConfigureWindow, 0, new Writer().u32(w).u16(0x4 | 0x8).u16(0).u32(nw).u32(nh).concat());
      await conn.sync();
    },
    async setTitle(title) {
      await prop(39, 31, 8, Buffer.from(title, 'latin1'));
      await prop(await internAtom(conn, '_NET_WM_NAME'), utf8, 8, Buffer.from(title, 'utf8'));
      await conn.sync();
    },
    async destroy() {
      await conn.void(OP.DestroyWindow, 0, new Writer().u32(w).concat());
      await conn.sync();
    },
    close: () => conn.close(),
  };
}

/** Waits until `fn` is true, or fails after `ms`. */
export async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 15));
  }
}
