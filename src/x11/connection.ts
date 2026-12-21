// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { connect as netConnect, type Socket } from 'node:net';

import { ComputerUseError } from '../errors.js';
import { readCookie } from './auth.js';
import { encodeRequest, pad4, protocolError, Reader, Writer } from './wire.js';

/* One connection to an X server, spoken in the X11 wire protocol. No Xlib, no binaries, no native code.
 * Every message from the server is untrusted: sizes are checked against caps before anything waits on or
 * allocates for them, and anything malformed closes the connection with a protocol_error. */

/** No reply larger than this is accepted (16 MiB). Captures are read in strips well under it. */
export const MAX_REPLY_BYTES = 16 * 1024 * 1024;
/** The connection setup the server sends (vendor, formats, screens, visuals). */
const MAX_SETUP_BYTES = 1024 * 1024;
const MAX_SCREENS = 64;
const MAX_FORMATS = 64;
const MAX_DEPTHS = 64;
const MAX_VISUALS_PER_DEPTH = 4096;
/** Requests sent and not yet answered: far above any use here, and below the 16-bit sequence wrap. */
const MAX_OUTSTANDING = 30_000;
export const DEFAULT_TIMEOUT_MS = 5_000;

export interface Visual {
  readonly id: number;
  readonly class: number;
  readonly redMask: number;
  readonly greenMask: number;
  readonly blueMask: number;
}

export interface Screen {
  readonly root: number;
  readonly width: number;
  readonly height: number;
  readonly rootDepth: number;
  readonly rootVisual: number;
  readonly visuals: ReadonlyMap<number, Visual & { readonly depth: number }>;
}

export interface PixmapFormat {
  readonly depth: number;
  readonly bitsPerPixel: number;
  readonly scanlinePad: number;
}

export interface Setup {
  readonly resourceIdBase: number;
  readonly resourceIdMask: number;
  /** In 4-byte units. */
  readonly maxRequestLength: number;
  readonly imageByteOrder: 'lsb' | 'msb';
  readonly minKeycode: number;
  readonly maxKeycode: number;
  readonly formats: readonly PixmapFormat[];
  readonly screens: readonly Screen[];
}

export interface XEvent {
  readonly code: number;
  readonly sent: boolean;
  /** The whole 32-byte event (a GenericEvent's extra bytes follow). */
  readonly reader: Reader;
}

export interface ConnectOptions {
  /** `:99`, `:99.0`, or a Unix socket path. Never read from the environment. */
  readonly display: string;
  /** With a socket-path display: its display number, used only to find the cookie. Without it, only a wildcard
   *  Xauthority entry can match (never a silent guess). */
  readonly displayNumber?: number;
  /** The Xauthority file to read the cookie from. Absent: connect without auth. */
  readonly xauthority?: string;
  /** TCP only when a host is given explicitly. */
  readonly host?: string;
  readonly timeoutMs?: number;
}

interface Pending {
  readonly seq16: number;
  readonly wantsReply: boolean;
  resolve: (r: Reader | null) => void;
  reject: (e: ComputerUseError) => void;
  done: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/** The display number and where its socket is. */
export function parseDisplay(display: string, host?: string, displayNumber?: number): { number: number | null; screen: number; path?: string; host?: string; port?: number } {
  if (host === undefined && display.startsWith('/')) return { number: displayNumber ?? null, screen: 0, path: display };
  const m = /^:(\d{1,5})(?:\.(\d{1,3}))?$/.exec(display);
  if (m === null) throw new ComputerUseError('display_unreachable', `"${display}" is not a display. Pass one like ":99", or a socket path.`, { display });
  const number = Number(m[1]);
  const screen = m[2] === undefined ? 0 : Number(m[2]);
  if (host !== undefined) return { number, screen, host, port: 6000 + number };
  return { number, screen, path: `/tmp/.X11-unix/X${number}` };
}

export class XConnection {
  readonly setup: Setup;
  readonly screen: Screen;
  private readonly socket: Socket;
  private readonly timeoutMs: number;
  private seq = 0;
  private queue: Pending[] = [];
  private chunks: Buffer[] = [];
  private buffered = 0;
  private nextId = 0;
  private bigRequests = false;
  private autoSyncQueued = false;
  private maxUnits: number;
  private closedWith: ComputerUseError | null = null;
  private readonly listeners = new Set<(e: XEvent) => void>();
  private readonly closeListeners = new Set<(e: ComputerUseError) => void>();

  private constructor(socket: Socket, setup: Setup, screen: Screen, leftover: Buffer, timeoutMs: number) {
    this.socket = socket;
    this.setup = setup;
    this.screen = screen;
    this.timeoutMs = timeoutMs;
    this.maxUnits = setup.maxRequestLength;
    socket.on('data', (d: Buffer) => this.onData(d));
    socket.on('error', (err) => this.fail(new ComputerUseError('closed', `The display connection failed: ${err.message}`)));
    socket.on('close', () => this.fail(new ComputerUseError('closed', 'The display connection closed.')));
    if (leftover.length > 0) this.onData(leftover);
  }

  /** Connects, authenticates and reads the setup. Refuses a server without what this SDK needs. */
  static async open(opts: ConnectOptions): Promise<XConnection> {
    const where = parseDisplay(opts.display, opts.host, opts.displayNumber);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const cookie = opts.xauthority === undefined ? null : await readCookie(opts.xauthority, where.number, where.host === undefined ? { local: true } : { local: false, host: where.host });
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = where.path !== undefined ? netConnect({ path: where.path }) : netConnect({ host: where.host!, port: where.port! });
      const t = setTimeout(() => {
        s.destroy();
        reject(new ComputerUseError('display_unreachable', `The display ${opts.display} didn't answer in ${timeoutMs} ms.`, { display: opts.display }));
      }, timeoutMs);
      s.once('connect', () => {
        clearTimeout(t);
        resolve(s);
      });
      s.once('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(t);
        reject(new ComputerUseError('display_unreachable', `The display ${opts.display} can't be reached (${err.code ?? err.message}). Is its X server running?`, { display: opts.display }));
      });
    });

    // The connection setup: LSB first, protocol 11.0, the cookie if there is one.
    const name = Buffer.from(cookie?.name ?? '', 'latin1');
    const data = cookie?.data ?? Buffer.alloc(0);
    const hello = new Writer().u8(0x6c).u8(0).u16(11).u16(0).u16(name.length).u16(data.length).u16(0).padded(name).padded(data).concat();
    socket.write(hello);

    const { body, leftover } = await readSetup(socket, timeoutMs, opts.display).catch((e: unknown) => {
      socket.destroy();
      throw e;
    });
    let setup: Setup;
    try {
      setup = parseSetup(body);
    } catch (e) {
      socket.destroy();
      throw e;
    }
    const screen = setup.screens[where.screen];
    if (screen === undefined) {
      socket.destroy();
      throw new ComputerUseError('display_unreachable', `The display has no screen ${where.screen}.`, { screens: setup.screens.length });
    }
    const conn = new XConnection(socket, setup, screen, leftover, timeoutMs);
    // BIG-REQUESTS when offered: only ever needed for long requests (a keymap change, a test app's property).
    try {
      const big = await conn.queryExtension('BIG-REQUESTS');
      if (big.present) {
        const r = await conn.request(big.major, 0, Buffer.alloc(0));
        const max = r.skipTo(8).u32('BIG-REQUESTS max');
        conn.bigRequests = true;
        conn.maxUnits = Math.max(conn.maxUnits, max);
      }
    } catch (e) {
      conn.close();
      throw e;
    }
    return conn;
  }

  get closed(): boolean {
    return this.closedWith !== null;
  }

  /** A new resource id from the server's range (test windows, GCs). */
  allocId(): number {
    const mask = this.setup.resourceIdMask >>> 0;
    const step = (mask & -mask) >>> 0;
    this.nextId += 1;
    const offset = (this.nextId * step) >>> 0;
    if (step === 0 || (offset & ~mask) !== 0) throw new ComputerUseError('protocol_error', 'Out of X resource ids on this connection.');
    return (this.setup.resourceIdBase | offset) >>> 0;
  }

  onEvent(fn: (e: XEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onClose(fn: (e: ComputerUseError) => void): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  /** A request with a reply. The reply's reader is positioned at 0 (the reply's first byte). */
  request(opcode: number, data: number, body: Buffer, timeoutMs = this.timeoutMs): Promise<ReplyReader> {
    return this.send(opcode, data, body, true, timeoutMs).then((r) => new ReplyReader(r!));
  }

  /**
   * A request with no reply. It settles once a later message shows the server got past it, so it rejects with
   * its X error when there is one. If no request with a reply follows in the same tick, a round trip is sent for
   * it automatically, so awaiting one on its own never hangs.
   */
  void(opcode: number, data: number, body: Buffer): Promise<void> {
    const p = this.send(opcode, data, body, false, this.timeoutMs).then(() => undefined);
    p.catch(() => undefined);
    if (!this.autoSyncQueued) {
      this.autoSyncQueued = true;
      setImmediate(() => {
        this.autoSyncQueued = false;
        const last = this.queue[this.queue.length - 1];
        if (this.closedWith === null && last !== undefined && !last.wantsReply) this.sync().catch(() => undefined);
      });
    }
    return p;
  }

  /** A round trip (GetInputFocus): settles every request sent before it. */
  async sync(timeoutMs = this.timeoutMs): Promise<void> {
    await this.request(43, 0, Buffer.alloc(0), timeoutMs);
  }

  async queryExtension(name: string): Promise<{ present: boolean; major: number; firstEvent: number; firstError: number }> {
    const n = Buffer.from(name, 'latin1');
    const r = await this.request(98, 0, new Writer().u16(n.length).u16(0).padded(n).concat());
    r.skipTo(8);
    const present = r.u8() === 1;
    return { present, major: r.u8(), firstEvent: r.u8(), firstError: r.u8() };
  }

  close(): void {
    if (this.closedWith === null) this.fail(new ComputerUseError('closed', 'The display connection was closed.'));
  }

  private send(opcode: number, data: number, body: Buffer, wantsReply: boolean, timeoutMs: number): Promise<Reader | null> {
    if (this.closedWith !== null) return Promise.reject(this.closedWith);
    if (this.queue.length >= MAX_OUTSTANDING) return Promise.reject(new ComputerUseError('timeout', 'Too many X requests are waiting for the server.'));
    let bytes: Buffer;
    try {
      bytes = encodeRequest(opcode, data, body, this.maxUnits, this.bigRequests);
    } catch (e) {
      return Promise.reject(e);
    }
    this.seq = (this.seq + 1) % 0x10000;
    return new Promise<Reader | null>((resolve, reject) => {
      const entry: Pending = { seq16: this.seq, wantsReply, resolve, reject, done: false, timer: null };
      // Every request is bounded, with or without a reply: a stalled server (another client's GrabServer) can't
      // hang a caller, or stop its release-and-restore from running.
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (entry.done) return;
          // Stays in the queue (so later replies still match in order), but nobody waits for it any more.
          entry.done = true;
          reject(new ComputerUseError('timeout', `The X server didn't answer in ${timeoutMs} ms.`, { opcode }));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.queue.push(entry);
      this.socket.write(bytes);
    });
  }

  private onData(d: Buffer): void {
    if (this.closedWith !== null) return;
    this.chunks.push(d);
    this.buffered += d.length;
    try {
      while (this.buffered >= 32) {
        const head = this.peek(32);
        const type = head.readUInt8(0);
        let total = 32;
        if (type === 1 || (type & 0x7f) === 35) {
          const extra = head.readUInt32LE(4);
          if (extra > (MAX_REPLY_BYTES - 32) / 4) throw protocolError('a reply over 16 MiB', { bytes: 32 + extra * 4 });
          total = 32 + extra * 4;
        }
        if (this.buffered < total) return;
        this.dispatch(this.take(total));
      }
    } catch (e) {
      this.fail(e instanceof ComputerUseError ? e : protocolError(String(e)));
    }
  }

  private peek(n: number): Buffer {
    if (this.chunks[0]!.length >= n) return this.chunks[0]!.subarray(0, n);
    const all = Buffer.concat(this.chunks, this.buffered);
    this.chunks = [all];
    return all.subarray(0, n);
  }

  private take(n: number): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.buffered);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.buffered = rest.length;
    return out;
  }

  private dispatch(msg: Buffer): void {
    const type = msg.readUInt8(0);
    if (type === 0 || type === 1) {
      const seq16 = msg.readUInt16LE(2);
      // Everything sent before this one has been processed: requests with no reply succeeded.
      while (this.queue.length > 0 && this.queue[0]!.seq16 !== seq16) {
        const e = this.queue.shift()!;
        if (e.wantsReply && !e.done) {
          const err = protocolError('a reply arrived out of order', { expected: e.seq16, got: seq16 });
          this.fail1(e, err);
          throw err;
        }
        this.settle(e, null);
      }
      const e = this.queue.shift();
      if (e === undefined) throw protocolError('an answer to no request', { seq: seq16 });
      if (type === 0) {
        const r = new Reader(msg);
        r.skip(1);
        const code = r.u8();
        r.skip(2);
        const badValue = r.u32();
        const minor = r.u16();
        const major = r.u8();
        this.fail1(e, new ComputerUseError('x_error', `The X server refused a request (${X_ERROR_NAMES[code] ?? `error ${code}`}).`, { code, major, minor, badValue }));
        return;
      }
      if (!e.wantsReply) {
        const err = protocolError('a reply to a request that has none', { seq: seq16 });
        this.fail1(e, err);
        throw err;
      }
      this.settle(e, new Reader(msg));
      return;
    }
    const code = type & 0x7f;
    const ev: XEvent = { code, sent: (type & 0x80) !== 0, reader: new Reader(msg) };
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // A listener's bug never breaks the connection.
      }
    }
  }

  private settle(e: Pending, r: Reader | null): void {
    if (e.timer !== null) clearTimeout(e.timer);
    if (e.done) return;
    e.done = true;
    e.resolve(r);
  }

  private fail1(e: Pending, err: ComputerUseError): void {
    if (e.timer !== null) clearTimeout(e.timer);
    if (e.done) return;
    e.done = true;
    e.reject(err);
  }

  private fail(err: ComputerUseError): void {
    if (this.closedWith !== null) return;
    this.closedWith = err;
    for (const e of this.queue) this.fail1(e, err);
    this.queue = [];
    this.chunks = [];
    this.buffered = 0;
    // end(), not destroy(): requests already written (key releases, the keymap restore) are still processed by
    // the server once it reads us again, then it sees us go.
    this.socket.end();
    const t = setTimeout(() => this.socket.destroy(), 30_000);
    t.unref?.();
    this.socket.once('close', () => clearTimeout(t));
    for (const fn of this.closeListeners) {
      try {
        fn(err);
      } catch {
        // ignored
      }
    }
  }
}

/** A reply with a cursor. `skipTo` moves to an absolute offset (replies have fixed layouts). */
export class ReplyReader extends Reader {
  constructor(r: Reader) {
    super(r.buf, true, 0);
  }

  skipTo(offset: number): this {
    if (offset < this.pos) this.pos = 0;
    this.skip(offset - this.pos, `offset ${offset}`);
    return this;
  }

  /** The data byte (the second byte of every reply). */
  get dataByte(): number {
    return this.buf.readUInt8(1);
  }
}

const X_ERROR_NAMES: Readonly<Record<number, string>> = {
  1: 'BadRequest', 2: 'BadValue', 3: 'BadWindow', 4: 'BadPixmap', 5: 'BadAtom', 6: 'BadCursor', 7: 'BadFont', 8: 'BadMatch',
  9: 'BadDrawable', 10: 'BadAccess', 11: 'BadAlloc', 12: 'BadColormap', 13: 'BadGContext', 14: 'BadIDChoice', 15: 'BadName',
  16: 'BadLength', 17: 'BadImplementation',
};
export const BAD_WINDOW = 3;
export const BAD_MATCH = 8;
export const BAD_DRAWABLE = 9;

/** Reads the 8-byte setup header, then its body, with a cap and a timeout. */
function readSetup(socket: Socket, timeoutMs: number, display: string): Promise<{ body: Buffer; leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let got = 0;
    const done = (err: ComputerUseError | null, value?: { body: Buffer; leftover: Buffer }): void => {
      clearTimeout(t);
      socket.off('data', onData);
      socket.off('close', onClose);
      if (err !== null) reject(err);
      else resolve(value!);
    };
    const t = setTimeout(() => done(new ComputerUseError('display_unreachable', `The display ${display} didn't finish the handshake in ${timeoutMs} ms.`)), timeoutMs);
    const onClose = (): void => done(new ComputerUseError('display_unreachable', `The display ${display} closed the connection during the handshake.`));
    const onData = (d: Buffer): void => {
      chunks.push(d);
      got += d.length;
      if (got < 8) return;
      const all = Buffer.concat(chunks, got);
      chunks = [all];
      const status = all.readUInt8(0);
      const extra = all.readUInt16LE(6) * 4;
      if (8 + extra > MAX_SETUP_BYTES) return done(protocolError('a connection setup over 1 MiB', { bytes: 8 + extra }));
      if (got < 8 + extra) return;
      const body = all.subarray(0, 8 + extra);
      const leftover = all.subarray(8 + extra);
      if (status === 1) return done(null, { body, leftover });
      const reasonLen = status === 0 ? all.readUInt8(1) : 0;
      const reason = status === 0 ? body.subarray(8, 8 + Math.min(reasonLen, extra)).toString('latin1').replace(/[^\x20-\x7e]/g, '?') : 'the server asked for more authentication';
      done(new ComputerUseError('auth_failed', `The display refused the connection: ${reason.trim() || 'no reason given'}. Check the Xauthority file passed in.`, { display }));
    };
    socket.on('data', onData);
    socket.once('close', onClose);
  });
}

/** The setup reply, every count checked. */
export function parseSetup(body: Buffer): Setup {
  const r = new Reader(body);
  r.skip(8, 'setup header');
  r.skip(4, 'release');
  const resourceIdBase = r.u32('resource base');
  const resourceIdMask = r.u32('resource mask');
  r.skip(4, 'motion buffer');
  const vendorLen = r.u16('vendor length');
  const maxRequestLength = r.u16('max request length');
  const nScreens = r.u8('screens');
  const nFormats = r.u8('formats');
  const imageByteOrder = r.u8('image byte order') === 0 ? 'lsb' : 'msb';
  r.skip(3, 'bitmap order/unit/pad');
  const minKeycode = r.u8('min keycode');
  const maxKeycode = r.u8('max keycode');
  r.skip(4, 'unused');
  r.skip(vendorLen + pad4(vendorLen), 'vendor');
  if (nScreens > MAX_SCREENS || nFormats > MAX_FORMATS) throw protocolError('too many screens or formats', { nScreens, nFormats });
  if (minKeycode < 8 || maxKeycode < minKeycode) throw protocolError('a bad keycode range', { minKeycode, maxKeycode });
  const formats: PixmapFormat[] = [];
  for (let i = 0; i < nFormats; i++) {
    const depth = r.u8('format depth');
    const bitsPerPixel = r.u8('format bpp');
    const scanlinePad = r.u8('format pad');
    r.skip(5, 'format unused');
    formats.push({ depth, bitsPerPixel, scanlinePad });
  }
  const screens: Screen[] = [];
  for (let s = 0; s < nScreens; s++) {
    const root = r.u32('root');
    r.skip(12, 'colormap/white/black');
    r.skip(4, 'input masks');
    const width = r.u16('width');
    const height = r.u16('height');
    r.skip(8, 'mm and maps');
    const rootVisual = r.u32('root visual');
    r.skip(2, 'backing/save-unders');
    const rootDepth = r.u8('root depth');
    const nDepths = r.u8('depths');
    if (nDepths > MAX_DEPTHS) throw protocolError('too many depths', { nDepths });
    const visuals = new Map<number, Visual & { depth: number }>();
    for (let d = 0; d < nDepths; d++) {
      const depth = r.u8('depth');
      r.skip(1, 'depth unused');
      const nVisuals = r.u16('visuals');
      r.skip(4, 'depth unused');
      if (nVisuals > MAX_VISUALS_PER_DEPTH) throw protocolError('too many visuals', { nVisuals });
      r.need(nVisuals * 24, 'visuals');
      for (let v = 0; v < nVisuals; v++) {
        const id = r.u32();
        const cls = r.u8();
        r.skip(3);
        const redMask = r.u32();
        const greenMask = r.u32();
        const blueMask = r.u32();
        r.skip(4);
        visuals.set(id, { id, class: cls, redMask, greenMask, blueMask, depth });
      }
    }
    screens.push({ root, width, height, rootDepth, rootVisual, visuals });
  }
  return { resourceIdBase, resourceIdMask, maxRequestLength, imageByteOrder, minKeycode, maxKeycode, formats, screens };
}
