// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import type { Backend, MouseButton, WindowBackend, WindowInfo } from '../backend.js';
import { ComputerUseError } from '../errors.js';
import { toRgb } from '../image.js';
import { keysymForChar } from '../keys.js';
import { BAD_DRAWABLE, BAD_MATCH, BAD_WINDOW, type ConnectOptions, MAX_REPLY_BYTES, XConnection } from './connection.js';
import {
  changeKeyboardMapping,
  EVENT,
  getGeometry,
  getImage,
  getKeyboardMapping,
  getProperty,
  getInputFocus,
  getWindowAttributes,
  grabServer,
  ungrabServer,
  internAtom,
  type KeyboardMapping,
  MAP_STATE,
  MASK,
  MAX_WINDOWS,
  propertyText,
  propertyU32s,
  queryTree,
  raiseWindow,
  selectInput,
  setInputFocus,
  translateCoordinates,
} from './requests.js';

/* The Linux backend: X11 spoken directly, input through XTEST FakeInput (the same path a real device takes,
 * so apps that ignore synthetic SendEvent input still take it; SendEvent is never used), pixels through GetImage
 * only when asked. */

const ATOM_STRING = 31;
const ATOM_WM_NAME = 39;
const ATOM_WM_CLASS = 67;
const XTEST = { KeyPress: 2, KeyRelease: 3, ButtonPress: 4, ButtonRelease: 5, MotionNotify: 6 } as const;
const BUTTON: Readonly<Record<MouseButton, number>> = { left: 1, middle: 2, right: 3 };
const SHIFT_L = 0xffe1;
const SHIFT_R = 0xffe2;
/** A capture is read in strips well under the 16 MiB reply cap. */
const STRIP_BYTES = 4 * 1024 * 1024;
/** After a spare keycode is remapped, apps get a MappingNotify and refresh their maps; give them a moment. */
const REMAP_SETTLE_MS = 30;
const DEFAULT_CHAR_DELAY_MS = 8;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const windowIdOf = (w: number): string => `0x${w.toString(16)}`;

export function parseWindowId(id: string): number {
  const m = /^0x([0-9a-f]{1,8})$/i.exec(id);
  if (m === null) throw new ComputerUseError('window_not_found', `"${id}" isn't a window id from this display.`, { id });
  return Number.parseInt(m[1]!, 16);
}

const isXError = (e: unknown, ...codes: number[]): boolean =>
  e instanceof ComputerUseError && e.code === 'x_error' && codes.includes(Number(e.details['code']));

export interface X11Options extends ConnectOptions {
  /** Delay between typed characters. */
  readonly charDelayMs?: number;
  /**
   * How long a borrowed keycode stays mapped after its last key, before it is put back (default 250 ms). Apps that
   * read their events in batches (Blender, once a frame) translate a key with the keymap as it is when they read
   * it: put back too soon, the character is lost.
   */
  readonly remapHoldMs?: number;
}

/** Default for remapHoldMs. */
export const DEFAULT_REMAP_HOLD_MS = 250;
/** How long to wait for the server's MappingNotify after borrowing a keycode. */
const MAPPING_NOTIFY_WAIT_MS = 500;

export class X11Backend implements Backend {
  readonly conn: XConnection;
  readonly charDelayMs: number;
  readonly remapHoldMs: number;
  /** When a borrowed keycode was last pressed: it stays mapped until remapHoldMs after this. */
  lastBorrowedUse = 0;
  private atoms = new Map<string, number>();
  private xtestMajor = 0;
  /** Spare keycodes remapped right now, to restore on close whatever happened. */
  readonly remapped = new Set<number>();

  private constructor(conn: XConnection, charDelayMs: number, remapHoldMs: number) {
    this.conn = conn;
    this.charDelayMs = charDelayMs;
    this.remapHoldMs = remapHoldMs;
  }

  static async connect(opts: X11Options): Promise<X11Backend> {
    const conn = await XConnection.open(opts);
    const b = new X11Backend(conn, opts.charDelayMs ?? DEFAULT_CHAR_DELAY_MS, opts.remapHoldMs ?? DEFAULT_REMAP_HOLD_MS);
    try {
      const xtest = await conn.queryExtension('XTEST');
      if (!xtest.present) throw new ComputerUseError('extension_missing', 'This X server has no XTEST extension, so nothing can be driven. Start Xvfb with its defaults (XTEST is on).');
      b.xtestMajor = xtest.major;
      // XTEST GetVersion 2.2: the server answers its own version; any reply means it's usable.
      await conn.request(b.xtestMajor, 0, Buffer.from([2, 0, 2, 0]));
    } catch (e) {
      conn.close();
      throw e;
    }
    return b;
  }

  get root(): number {
    return this.conn.screen.root;
  }

  async atom(name: string): Promise<number> {
    const known = this.atoms.get(name);
    if (known !== undefined) return known;
    const a = await internAtom(this.conn, name, false);
    this.atoms.set(name, a);
    return a;
  }

  async listWindows(): Promise<WindowInfo[]> {
    const clientList = propertyU32s(await getProperty(this.conn, this.root, await this.atom('_NET_CLIENT_LIST')), MAX_WINDOWS);
    let ids: number[];
    if (clientList.length > 0) {
      ids = clientList;
    } else {
      // No window manager (bare Xvfb): the root's children that are mapped and not override-redirect.
      const { children } = await queryTree(this.conn, this.root);
      const attrs = await Promise.all(children.map((w) => getWindowAttributes(this.conn, w).then((a) => ({ w, a }), () => null)));
      ids = attrs.filter((x): x is NonNullable<typeof x> => x !== null && !x.a.overrideRedirect && x.a.mapState !== MAP_STATE.Unmapped).map((x) => x.w);
    }
    const infos = await Promise.all(ids.slice(0, MAX_WINDOWS).map((w) => this.windowInfo(w).catch(() => null)));
    return infos.filter((x): x is WindowInfo => x !== null);
  }

  /** One window's details. Every field from the app is cut to its cap and is data. */
  async windowInfo(w: number): Promise<WindowInfo> {
    const [netName, utf8, netPid] = await Promise.all([this.atom('_NET_WM_NAME'), this.atom('UTF8_STRING'), this.atom('_NET_WM_PID')]);
    const [attrs, geo, at, name, wmName, cls, pid] = await Promise.all([
      getWindowAttributes(this.conn, w),
      getGeometry(this.conn, w),
      translateCoordinates(this.conn, w, this.root, 0, 0),
      getProperty(this.conn, w, netName, utf8),
      getProperty(this.conn, w, ATOM_WM_NAME, 0),
      getProperty(this.conn, w, ATOM_WM_CLASS, ATOM_STRING),
      getProperty(this.conn, w, netPid, 0),
    ]);
    const classParts = cls === null ? [] : cls.value.toString('latin1').split('\0');
    const cut = (s: string | undefined): string | null => (s === undefined || s === '' ? null : [...s].slice(0, 1024).join(''));
    const pidList = propertyU32s(pid, 1);
    return {
      id: windowIdOf(w),
      pid: pidList.length === 1 ? pidList[0]! : null,
      instance: cut(classParts[0]),
      className: cut(classParts[1]),
      title: propertyText(name, true) ?? propertyText(wmName, false),
      x: at.x,
      y: at.y,
      width: geo.width,
      height: geo.height,
      viewable: attrs.mapState === MAP_STATE.Viewable,
    };
  }

  async watchWindows(fn: () => void): Promise<() => void> {
    await selectInput(this.conn, this.root, MASK.SubstructureNotify | MASK.PropertyChange);
    const off = this.conn.onEvent((ev) => {
      if (ev.code === EVENT.CreateNotify) {
        // A new window's title may be set after it maps: watch its properties too.
        const child = ev.reader.buf.readUInt32LE(8);
        void selectInput(this.conn, child, MASK.PropertyChange | MASK.StructureNotify);
      }
      if (ev.code === EVENT.CreateNotify || ev.code === EVENT.MapNotify || ev.code === EVENT.PropertyNotify || ev.code === EVENT.ConfigureNotify || ev.code === EVENT.DestroyNotify) fn();
    });
    return off;
  }

  async attach(id: string): Promise<WindowBackend> {
    const w = parseWindowId(id);
    try {
      await getWindowAttributes(this.conn, w);
    } catch (e) {
      if (isXError(e, BAD_WINDOW)) throw new ComputerUseError('window_not_found', `There's no window ${id} on this display.`, { id });
      throw e;
    }
    await selectInput(this.conn, w, MASK.StructureNotify | MASK.PropertyChange);
    return new X11Window(this, w);
  }

  // ── Input (XTEST FakeInput) ──

  fakeInput(type: number, detail: number, rootX = 0, rootY = 0): Promise<void> {
    const body = Buffer.alloc(32);
    body.writeUInt8(type, 0);
    body.writeUInt8(detail, 1);
    body.writeUInt32LE(0, 4); // CurrentTime
    body.writeUInt32LE(type === XTEST.MotionNotify ? this.root : 0, 8);
    body.writeInt16LE(rootX, 20);
    body.writeInt16LE(rootY, 22);
    return this.conn.void(this.xtestMajor, 2, body);
  }

  async keyboard(): Promise<KeyboardMapping> {
    const { minKeycode, maxKeycode } = this.conn.setup;
    const map = await getKeyboardMapping(this.conn, minKeycode, maxKeycode - minKeycode + 1);
    this.perKeycode = map.perKeycode;
    return map;
  }

  /**
   * Puts every borrowed keycode back once apps have had remapHoldMs since its last key to read it. Called at the end
   * of every batch (and so on success); an error, an abort or close puts them back at once instead.
   */
  async settleBorrowed(): Promise<void> {
    if (this.remapped.size === 0) return;
    const wait = this.lastBorrowedUse + this.remapHoldMs - Date.now();
    if (wait > 0) await sleep(wait);
    await this.restoreCodes([...this.remapped]);
  }

  /** Keysyms per keycode on this display (fixed for the server's life). */
  perKeycode = 0;

  /** Puts the given borrowed keycodes back to NoSymbol (they were empty before), and waits for the server. */
  async restoreCodes(codes: readonly number[]): Promise<void> {
    const mine = codes.filter((c) => this.remapped.has(c));
    if (mine.length === 0) return;
    if (this.perKeycode === 0) this.perKeycode = (await this.keyboard()).perKeycode;
    const per = this.perKeycode;
    for (const c of mine) this.remapped.delete(c);
    const sent = mine.map((code) => changeKeyboardMapping(this.conn, code, per, new Array<number>(per).fill(0)));
    await Promise.all([...sent, this.conn.sync()]);
  }

  async close(): Promise<void> {
    if (this.conn.closed) return;
    if (this.remapped.size > 0) await this.restoreCodes([...this.remapped]).catch(() => undefined);
    this.conn.close();
  }
}

/** Where a keysym sits on the current map: its keycode, and whether it needs Shift (level 1). */
function findKeysym(map: KeyboardMapping, keysym: number): { code: number; shift: boolean } | null {
  const per = map.perKeycode;
  const n = map.keysyms.length / per;
  for (const level of [0, 1]) {
    if (level >= per) break;
    for (let i = 0; i < n; i++) if (map.keysyms[i * per + level] === keysym) return { code: map.firstKeycode + i, shift: level === 1 };
  }
  // A letter whose map lists only the lower case (level 1 empty): X derives the upper case with Shift.
  if (keysym >= 0x41 && keysym <= 0x5a) {
    const lower = findKeysym(map, keysym + 0x20);
    if (lower !== null && !lower.shift && map.keysyms[(lower.code - map.firstKeycode) * per + 1] === 0) return { code: lower.code, shift: true };
  }
  return null;
}

/** Keycodes with no keysym at all: free to borrow while typing. */
function spareKeycodes(map: KeyboardMapping): number[] {
  const per = map.perKeycode;
  const out: number[] = [];
  for (let i = map.keysyms.length / per - 1; i >= 0; i--) {
    let empty = true;
    for (let l = 0; l < per; l++) if (map.keysyms[i * per + l] !== 0) empty = false;
    if (empty) out.push(map.firstKeycode + i);
  }
  return out;
}

/** How many times focus() raises, focuses and checks before it fails, and the pause between (v0.2.1). */
const FOCUS_TRIES = 5;
const FOCUS_RETRY_MS = 20;
class X11Window implements WindowBackend {
  private readonly b: X11Backend;
  private readonly w: number;
  private gone = false;
  /** Keys held by key(), by keysym: the keycode pressed, whether Shift was taken for it, and whether the code is borrowed. */
  private readonly held = new Map<number, { code: number; shift: boolean; borrowed: boolean }>();
  /** Every keycode down right now (key() and type()), so nothing can be left pressed. */
  private readonly keysDown = new Set<number>();
  private readonly buttonsDown = new Set<number>();
  /** Shift is shared: an explicit Shift key and shifted characters each hold it; it goes up when the last lets go. */
  private shiftRefs = 0;
  private shiftCode: number | null = null;
  private readonly goneListeners = new Set<() => void>();
  private readonly offEvent: () => void;
  private readonly offClose: () => void;

  constructor(b: X11Backend, w: number) {
    this.b = b;
    this.w = w;
    this.offEvent = b.conn.onEvent((ev) => {
      if (ev.code === EVENT.DestroyNotify && ev.reader.buf.readUInt32LE(8) === this.w) this.markGone();
    });
    this.offClose = b.conn.onClose(() => this.markGone());
  }

  private markGone(): void {
    if (this.gone) return;
    this.gone = true;
    for (const fn of this.goneListeners) fn();
  }

  private alive(): void {
    if (this.b.conn.closed) throw new ComputerUseError('closed', 'The display connection is closed (it stopped answering, or it was closed). Connect again.', { id: windowIdOf(this.w) });
    if (this.gone) throw new ComputerUseError('window_gone', 'The window was closed. Attach to another window.', { id: windowIdOf(this.w) });
  }

  /** An X error about this window means it's gone (or not on screen); anything else is passed on. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    this.alive();
    try {
      return await fn();
    } catch (e) {
      if (isXError(e, BAD_WINDOW, BAD_DRAWABLE)) {
        this.markGone();
        this.alive();
      }
      if (isXError(e, BAD_MATCH)) throw new ComputerUseError('window_not_viewable', "The window isn't on screen (it may be minimised or hidden).", { id: windowIdOf(this.w) });
      throw e;
    }
  }

  info(): Promise<WindowInfo> {
    return this.guard(() => this.b.windowInfo(this.w));
  }

  /**
   * The part of the window that is on the screen, in root coordinates. Input fractions and captures both use this
   * same rectangle, so a point at (0.5, 0.5) of a capture is where (0.5, 0.5) of a click lands.
   */
  private async visible(): Promise<{ x: number; y: number; width: number; height: number }> {
    const [geo, at] = await Promise.all([getGeometry(this.b.conn, this.w), translateCoordinates(this.b.conn, this.w, this.b.root, 0, 0)]);
    const s = this.b.conn.screen;
    const x0 = Math.max(0, at.x);
    const y0 = Math.max(0, at.y);
    const x1 = Math.min(s.width, at.x + geo.width);
    const y1 = Math.min(s.height, at.y + geo.height);
    if (x1 <= x0 || y1 <= y0) throw new ComputerUseError('window_not_viewable', 'The window is entirely off the screen.', { id: windowIdOf(this.w) });
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  move(fx: number, fy: number): Promise<void> {
    return this.guard(async () => {
      if (!(fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1)) throw new ComputerUseError('coord_outside', 'A point is given as fractions from 0 to 1 of the window; nothing was sent.', { x: fx, y: fy });
      const v = await this.visible();
      const rx = v.x + Math.min(v.width - 1, Math.floor(fx * v.width));
      const ry = v.y + Math.min(v.height - 1, Math.floor(fy * v.height));
      await this.b.fakeInput(XTEST.MotionNotify, 0, rx, ry);
    });
  }

  button(button: MouseButton, down: boolean): Promise<void> {
    return this.guard(async () => {
      const n = BUTTON[button];
      if (down) this.buttonsDown.add(n);
      await this.b.fakeInput(down ? XTEST.ButtonPress : XTEST.ButtonRelease, n);
      if (!down) this.buttonsDown.delete(n);
    });
  }

  scrollNotch(dx: -1 | 0 | 1, dy: -1 | 0 | 1): Promise<void> {
    return this.guard(async () => {
      // X wheel buttons: 4 up, 5 down, 6 left, 7 right. A press and a release make one notch.
      const n = dy < 0 ? 4 : dy > 0 ? 5 : dx < 0 ? 6 : 7;
      await this.b.fakeInput(XTEST.ButtonPress, n);
      await this.b.fakeInput(XTEST.ButtonRelease, n);
    });
  }

  private async pressCode(code: number): Promise<void> {
    this.keysDown.add(code);
    await this.b.fakeInput(XTEST.KeyPress, code);
  }

  private async releaseCode(code: number): Promise<void> {
    await this.b.fakeInput(XTEST.KeyRelease, code);
    this.keysDown.delete(code);
  }

  private async shiftDown(map: KeyboardMapping): Promise<void> {
    this.shiftCode ??= findKeysym(map, SHIFT_L)?.code ?? null;
    if (this.shiftCode === null) return;
    if (this.shiftRefs++ === 0) await this.pressCode(this.shiftCode);
  }

  private async shiftUp(): Promise<void> {
    if (this.shiftCode === null || this.shiftRefs === 0) return;
    if (--this.shiftRefs === 0) await this.releaseCode(this.shiftCode);
  }

  /**
   * Presses or releases one key. A key-down records the keycode it used (and whether it took Shift, or borrowed a
   * spare keycode); its key-up releases exactly that, and puts back only its own borrowed code. Nothing is looked
   * up again on the way up, so a chord of several borrowed keys releases every one.
   */
  key(keysym: number, down: boolean): Promise<boolean> {
    return this.guard(async () => {
      if (down) {
        if (this.held.has(keysym)) return false;
        const map = await this.b.keyboard();
        if (keysym === SHIFT_L || keysym === SHIFT_R) {
          await this.shiftDown(map);
          this.held.set(keysym, { code: -1, shift: true, borrowed: false });
          return false;
        }
        let at = findKeysym(map, keysym);
        let borrowed = false;
        if (at === null) {
          // A key not on the map: borrow a spare keycode for it, like typing does.
          const spare = spareKeycodes(map).find((c) => !this.b.remapped.has(c));
          if (spare === undefined) throw new ComputerUseError('text_unmappable', 'No free key is left to send that key with.', { keysym });
          await this.remap(map, spare, keysym);
          at = { code: spare, shift: false };
          borrowed = true;
        }
        this.held.set(keysym, { code: at.code, shift: at.shift, borrowed });
        if (at.shift) await this.shiftDown(map);
        await this.pressCode(at.code);
        if (borrowed) this.b.lastBorrowedUse = Date.now();
        return borrowed;
      }
      const h = this.held.get(keysym);
      if (h === undefined) return false;
      this.held.delete(keysym);
      if (h.code >= 0) await this.releaseCode(h.code);
      if (h.shift) await this.shiftUp();
      // A borrowed code stays mapped until the batch ends (settleBorrowed), so a batch-reading app can read it.
      if (h.borrowed) this.b.lastBorrowedUse = Date.now();
      return false;
    });
  }

  private async remap(map: KeyboardMapping, code: number, keysym: number): Promise<void> {
    const syms = new Array<number>(map.perKeycode).fill(0);
    syms[0] = keysym;
    if (map.perKeycode > 1) syms[1] = keysym;
    this.b.remapped.add(code);
    // The server tells every client with a MappingNotify; ours arriving means it has been sent to the app too.
    const notified = this.mappingNotify(code);
    await changeKeyboardMapping(this.b.conn, code, map.perKeycode, syms);
    await this.b.conn.sync();
    await notified;
    await sleep(REMAP_SETTLE_MS);
  }

  /** Resolves when this connection gets the MappingNotify for `code` (or after a bounded wait). */
  private mappingNotify(code: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, MAPPING_NOTIFY_WAIT_MS);
      const off = this.b.conn.onEvent((ev) => {
        // MappingNotify: request (1 = Keyboard) at 4, first keycode at 5, count at 6.
        const r = ev.reader.buf;
        if (ev.code === EVENT.MappingNotify && r.readUInt8(4) === 1 && code >= r.readUInt8(5) && code < r.readUInt8(5) + r.readUInt8(6)) done();
      });
      function done(): void {
        clearTimeout(t);
        off();
        resolve();
      }
    });
  }

  type(text: string, signal?: AbortSignal): Promise<number> {
    return this.guard(async () => {
      const map = await this.b.keyboard();
      const chars = [...text];
      const syms = chars.map((ch) => {
        const s = keysymForChar(ch);
        if (s === null) throw new ComputerUseError('text_unmappable', `The character U+${ch.codePointAt(0)!.toString(16).padStart(4, '0')} can't be typed (it's a control character).`);
        return s;
      });
      let spares = spareKeycodes(map).filter((c) => !this.b.remapped.has(c));
      const borrowed = new Map<number, number>(); // keysym → spare keycode, for this text only
      const mine = new Set<number>(); // keycodes this call pressed
      let shifted = false;
      let viaBorrowed = 0;
      let ok = false;
      try {
        for (let i = 0; i < chars.length; i++) {
          if (signal?.aborted === true) throw new ComputerUseError('aborted', 'Stopped before the text was all typed.', { typed: i });
          this.alive();
          const sym = syms[i]!;
          let at = findKeysym(map, sym);
          if (at === null) {
            let code = borrowed.get(sym);
            if (code === undefined) {
              if (borrowed.size >= spares.length) {
                // Every spare is in use (by this text, or held from an earlier step): give apps time to read what
                // was typed, put every borrowed code back, and work out the spares again (Sam on #5).
                await this.b.conn.sync();
                await this.b.settleBorrowed();
                borrowed.clear();
                spares = spareKeycodes(map).filter((c) => !this.b.remapped.has(c));
              }
              code = spares[borrowed.size];
              if (code === undefined) throw new ComputerUseError('text_unmappable', 'This display has no free key to type that character with.', { index: i });
              await this.remap(map, code, sym);
              borrowed.set(sym, code);
            }
            at = { code, shift: false };
            viaBorrowed++;
            this.b.lastBorrowedUse = Date.now();
          }
          // The focus checked and the character sent with the server held (v0.2.1): no other window can take the focus
          // in between, so a window that grabs it mid-text gets none of it. The delay between characters is not held.
          const key = at;
          // Raised and focused OUTSIDE the hold (a window manager must be free to act on it), then checked and sent
          // inside it; taken again and retried a few times if another window got there in between (Geen on #11).
          for (let attempt = 0; ; attempt++) {
            const sent = await this.exclusive(async () => {
              if (!(await this.holdsFocus())) return false;
              if (key.shift) {
              await this.shiftDown(map);
              shifted = true;
            }
            mine.add(key.code);
            await this.pressCode(key.code);
            await this.releaseCode(key.code);
            mine.delete(key.code);
              if (key.shift) {
                await this.shiftUp();
                shifted = false;
              }
              return true;
            });
            if (sent) break;
            if (attempt + 1 >= FOCUS_TRIES) throw new ComputerUseError('focus_lost', 'Another window kept the keyboard focus, so the rest of the text was not sent. Try again.', { id: windowIdOf(this.w), typed: i });
            await sleep(FOCUS_RETRY_MS);
            await raiseWindow(this.b.conn, this.w);
            await setInputFocus(this.b.conn, this.w);
            await this.b.conn.sync();
          }
          if (this.b.charDelayMs > 0) await sleep(this.b.charDelayMs);
          if (viaBorrowed > 0 && borrowed.has(sym)) this.b.lastBorrowedUse = Date.now();
        }
        await this.b.conn.sync();
        ok = true;
        return viaBorrowed;
      } finally {
        // Release only what this call pressed (a mouse button held by an earlier `down` step stays held). On
        // success the borrowed codes stay mapped until the batch ends (settleBorrowed); on an error or an abort
        // they are put back now.
        for (const code of mine) await this.releaseCode(code).catch(() => undefined);
        if (shifted) await this.shiftUp().catch(() => undefined);
        if (!ok && borrowed.size > 0) await this.b.restoreCodes([...borrowed.values()]).catch(() => undefined);
      }
    });
  }

  settle(): Promise<void> {
    return this.b.settleBorrowed();
  }

  /**
   * Raises the window and gives it the focus, outside any hold (a window manager must be free to act on both). It
   * doesn't check: the check is isTarget, made with the display held, just before input is sent (v0.2.1).
   */
  focus(_at?: { readonly fx: number; readonly fy: number }): Promise<void> {
    return this.guard(async () => {
      const attrs = await getWindowAttributes(this.b.conn, this.w);
      if (attrs.mapState !== MAP_STATE.Viewable) throw new ComputerUseError('window_not_viewable', "The window isn't on screen (it may be minimised or hidden).", { id: windowIdOf(this.w) });
      await raiseWindow(this.b.conn, this.w);
      await setInputFocus(this.b.conn, this.w);
      await this.b.conn.sync();
    });
  }

  /**
   * `fn` with the server held (GrabServer): no other client's request runs until it ends, so what `fn` checks (the
   * focus, what is on top) is still true when its input is sent (v0.2.1). Only checks and input go inside it, never a
   * raise or a wait. Always let go, whatever `fn` does; a connection that dies lets go by itself.
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.guard(async () => {
      await grabServer(this.b.conn);
      try {
        return await fn();
      } finally {
        await ungrabServer(this.b.conn).catch(() => undefined);
        await this.b.conn.sync().catch(() => undefined);
      }
    });
  }

  /** Whether the X focus is this window or a window inside it (an app can focus one of its own children). */
  private async holdsFocus(): Promise<boolean> {
    let f = await getInputFocus(this.b.conn);
    // None (0) or PointerRoot (1): nobody's window holds the focus, so not this one (Geen on #11: walking up from 1
    // asked the server for a window that isn't one, and its BadWindow read as "this window is gone").
    if (f <= 1) return false;
    for (let depth = 0; f !== this.b.root && depth < 32; depth++) {
      if (f === this.w) return true;
      // Another client's window can go between two requests: not ours, never "ours is gone".
      const parent = await queryTree(this.b.conn, f).then((t) => t.parent, () => 0);
      if (parent <= 1) return false;
      f = parent;
    }
    return false;
  }

  /**
   * Whether input sent now reaches this window: it holds the focus, and (with `at`) nothing is on top of that point.
   * Only reads; changes nothing, so it can run with the display held (v0.2.1, Geen on #11).
   */
  isTarget(at?: { readonly fx: number; readonly fy: number }): Promise<boolean> {
    return this.guard(async () => (await this.holdsFocus()) && (at === undefined || !(await this.coveredAt(at.fx, at.fy))));
  }

  /** Whether another mapped top-level window above this one covers the point (fractions of this window). */
  private async coveredAt(fx: number, fy: number): Promise<boolean> {
    const v = await this.visible();
    const rx = v.x + Math.min(v.width - 1, Math.floor(fx * v.width));
    const ry = v.y + Math.min(v.height - 1, Math.floor(fy * v.height));
    // This window's top-level: its ancestor whose parent is the root.
    let top = this.w;
    for (let depth = 0; depth < 32; depth++) {
      const parent = (await queryTree(this.b.conn, top)).parent;
      if (parent === this.b.root || parent === 0) break;
      top = parent;
    }
    const stack = (await queryTree(this.b.conn, this.b.root)).children; // bottom to top
    const i = stack.indexOf(top);
    // Not found among the root's windows (it moved or went while checked): fail closed, as covered, so nothing is sent
    // (Frank on #11).
    if (i < 0) return true;
    for (const other of stack.slice(i + 1)) {
      const a = await getWindowAttributes(this.b.conn, other).catch(() => null);
      if (a === null || a.mapState !== MAP_STATE.Viewable) continue;
      const g = await getGeometry(this.b.conn, other).catch(() => null);
      if (g === null) continue;
      if (rx >= g.x && rx < g.x + g.width && ry >= g.y && ry < g.y + g.height) return true;
    }
    return false;
  }

  capture(): Promise<{ width: number; height: number; rgb: Buffer }> {
    return this.guard(async () => {
      const attrs = await getWindowAttributes(this.b.conn, this.w);
      if (attrs.mapState !== MAP_STATE.Viewable) throw new ComputerUseError('window_not_viewable', "The window isn't on screen, so there's nothing to see.", { id: windowIdOf(this.w) });
      // What a person would see: the window's rectangle of the screen, clipped to the screen (the same
      // rectangle input fractions use).
      const { x: x0, y: y0, width, height } = await this.visible();
      const s = this.b.conn.screen;
      if (width > 4096 || height > 4096) throw new ComputerUseError('capture_too_large', 'The window is larger than 4096 pixels on a side.', { width, height });
      const fmt = this.b.conn.setup.formats.find((f) => f.depth === s.rootDepth);
      const visual = s.visuals.get(s.rootVisual);
      if (fmt === undefined || visual === undefined || ![16, 24, 32].includes(fmt.bitsPerPixel)) {
        throw new ComputerUseError('protocol_error', "This display's pixel format isn't one this SDK reads (16, 24 or 32 bits per pixel, true colour).", { depth: s.rootDepth });
      }
      const stride = Math.ceil((width * fmt.bitsPerPixel) / fmt.scanlinePad) * (fmt.scanlinePad / 8);
      const rowsPerStrip = Math.max(1, Math.floor(Math.min(STRIP_BYTES, MAX_REPLY_BYTES - 64) / stride));
      const parts: Buffer[] = [];
      for (let y = 0; y < height; y += rowsPerStrip) {
        const rows = Math.min(rowsPerStrip, height - y);
        const img = await getImage(this.b.conn, this.b.root, x0, y0 + y, width, rows);
        if (img.data.length < stride * rows) throw new ComputerUseError('protocol_error', 'The X server sent less image data than asked for.', { got: img.data.length, want: stride * rows });
        parts.push(toRgb(img.data, width, rows, { bitsPerPixel: fmt.bitsPerPixel as 16 | 24 | 32, stride, byteOrder: this.b.conn.setup.imageByteOrder, redMask: visual.redMask, greenMask: visual.greenMask, blueMask: visual.blueMask }));
      }
      return { width, height, rgb: Buffer.concat(parts) };
    });
  }

  /**
   * Releases every key and button held, then puts back every borrowed keycode. Used on any failure and on detach.
   * The requests are all written before anything is awaited, so even a stalled server gets them in one go, and
   * the wait is bounded by one timeout.
   */
  async releaseAll(): Promise<void> {
    if (this.b.conn.closed) return;
    const keys = [...this.keysDown].reverse();
    const buttons = [...this.buttonsDown];
    this.keysDown.clear();
    this.buttonsDown.clear();
    this.held.clear();
    this.shiftRefs = 0;
    const sent = [...keys.map((k) => this.b.fakeInput(XTEST.KeyRelease, k)), ...buttons.map((n) => this.b.fakeInput(XTEST.ButtonRelease, n))];
    const restore = this.b.remapped.size > 0 ? this.b.restoreCodes([...this.b.remapped]) : Promise.resolve();
    await Promise.allSettled([...sent, restore]);
  }

  flush(): Promise<void> {
    return this.b.conn.sync();
  }

  onGone(fn: () => void): () => void {
    this.goneListeners.add(fn);
    return () => this.goneListeners.delete(fn);
  }

  async detach(): Promise<void> {
    await this.releaseAll().catch(() => undefined);
    this.offEvent();
    this.offClose();
    this.goneListeners.clear();
  }
}
