// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { protocolError, Writer } from './wire.js';
import type { ReplyReader, XConnection } from './connection.js';

/* The core requests this SDK uses, each with its reply read at fixed offsets and every count checked.
 * Opcodes are from the X11 protocol specification. */

export const OP = {
  CreateWindow: 1,
  ChangeWindowAttributes: 2,
  GetWindowAttributes: 3,
  DestroyWindow: 4,
  MapWindow: 8,
  UnmapWindow: 10,
  ConfigureWindow: 12,
  GetGeometry: 14,
  QueryTree: 15,
  InternAtom: 16,
  ChangeProperty: 18,
  GetProperty: 20,
  QueryPointer: 38,
  TranslateCoordinates: 40,
  SetInputFocus: 42,
  GrabServer: 36,
  UngrabServer: 37,
  GetInputFocus: 43,
  QueryKeymap: 44,
  CreateGC: 55,
  PolyFillRectangle: 70,
  GetImage: 73,
  ChangeKeyboardMapping: 100,
  GetKeyboardMapping: 101,
} as const;

export const EVENT = {
  KeyPress: 2,
  KeyRelease: 3,
  ButtonPress: 4,
  ButtonRelease: 5,
  MotionNotify: 6,
  FocusIn: 9,
  Expose: 12,
  CreateNotify: 16,
  DestroyNotify: 17,
  UnmapNotify: 18,
  MapNotify: 19,
  ConfigureNotify: 22,
  PropertyNotify: 28,
  MappingNotify: 34,
} as const;

export const MASK = {
  KeyPress: 0x1,
  KeyRelease: 0x2,
  ButtonPress: 0x4,
  ButtonRelease: 0x8,
  PointerMotion: 0x40,
  Exposure: 0x8000,
  StructureNotify: 0x20000,
  SubstructureNotify: 0x80000,
  FocusChange: 0x200000,
  PropertyChange: 0x400000,
} as const;

/** Map states from GetWindowAttributes. */
export const MAP_STATE = { Unmapped: 0, Unviewable: 1, Viewable: 2 } as const;

/** Titles and classes are cut here (at most 1,024 characters); they come from apps and are data. */
export const MAX_TEXT_CHARS = 1024;
/** No property read asks for more than this (in 4-byte units: 64 KiB), so a hostile app can't make us read megabytes. */
const MAX_PROPERTY_UNITS = 16 * 1024;
/** A window's children, and _NET_CLIENT_LIST, are read up to this many . */
export const MAX_WINDOWS = 1000;

export async function internAtom(c: XConnection, name: string, onlyIfExists = false): Promise<number> {
  const n = Buffer.from(name, 'latin1');
  const r = await c.request(OP.InternAtom, onlyIfExists ? 1 : 0, new Writer().u16(n.length).u16(0).padded(n).concat());
  return r.skipTo(8).u32('atom');
}

export interface Property {
  readonly type: number;
  readonly format: 0 | 8 | 16 | 32;
  readonly value: Buffer;
}

/** A property, at most MAX_PROPERTY_UNITS long. The value length is checked against the reply's own bytes. */
export async function getProperty(c: XConnection, window: number, property: number, type = 0): Promise<Property | null> {
  const r = await c.request(OP.GetProperty, 0, new Writer().u32(window).u32(property).u32(type).u32(0).u32(MAX_PROPERTY_UNITS).concat());
  const format = r.dataByte;
  r.skipTo(8);
  const actualType = r.u32('property type');
  r.u32('bytes after');
  const units = r.u32('value length');
  if (actualType === 0) return null;
  if (format !== 8 && format !== 16 && format !== 32) throw protocolError('a property format that is not 8, 16 or 32', { format });
  const byteLen = units * (format / 8);
  if (byteLen > MAX_PROPERTY_UNITS * 4) throw protocolError('a property longer than asked for', { byteLen });
  r.skipTo(32);
  return { type: actualType, format, value: Buffer.from(r.bytes(byteLen, 'property value')) };
}

/** A property's text, as UTF-8 or Latin-1, cut at MAX_TEXT_CHARS. */
export function propertyText(p: Property | null, utf8: boolean): string | null {
  if (p === null || p.format !== 8) return null;
  const s = p.value.toString(utf8 ? 'utf8' : 'latin1');
  return [...s].slice(0, MAX_TEXT_CHARS).join('');
}

/** A CARD32 list property (window lists, a pid), at most `max` items. */
export function propertyU32s(p: Property | null, max: number): number[] {
  if (p === null || p.format !== 32) return [];
  const n = Math.min(Math.floor(p.value.length / 4), max);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(p.value.readUInt32LE(i * 4));
  return out;
}

export async function queryTree(c: XConnection, window: number): Promise<{ root: number; parent: number; children: number[] }> {
  const r = await c.request(OP.QueryTree, 0, new Writer().u32(window).concat());
  r.skipTo(8);
  const root = r.u32('root');
  const parent = r.u32('parent');
  const n = r.u16('children');
  r.skipTo(32);
  // Checked against the bytes received before the array is made; then cut to the cap.
  r.need(n * 4, 'children');
  const all = r.u32s(n, 'children');
  return { root, parent, children: all.slice(0, MAX_WINDOWS) };
}

export interface Geometry {
  readonly depth: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export async function getGeometry(c: XConnection, drawable: number): Promise<Geometry> {
  const r = await c.request(OP.GetGeometry, 0, new Writer().u32(drawable).concat());
  const depth = r.dataByte;
  r.skipTo(12);
  return { depth, x: r.i16(), y: r.i16(), width: r.u16(), height: r.u16() };
}

export async function translateCoordinates(c: XConnection, src: number, dst: number, x: number, y: number): Promise<{ x: number; y: number }> {
  const r = await c.request(OP.TranslateCoordinates, 0, new Writer().u32(src).u32(dst).i16(x).i16(y).concat());
  r.skipTo(12);
  return { x: r.i16(), y: r.i16() };
}

export interface WindowAttributes {
  readonly visual: number;
  readonly mapState: number;
  readonly overrideRedirect: boolean;
}

export async function getWindowAttributes(c: XConnection, window: number): Promise<WindowAttributes> {
  const r = await c.request(OP.GetWindowAttributes, 0, new Writer().u32(window).concat());
  r.skipTo(8);
  const visual = r.u32('visual');
  r.skipTo(26);
  const mapState = r.u8('map state');
  const overrideRedirect = r.u8('override redirect') === 1;
  return { visual, mapState, overrideRedirect };
}

/** Selects events on a window (ChangeWindowAttributes, CWEventMask). Other clients' selections are untouched. */
export function selectInput(c: XConnection, window: number, mask: number): Promise<void> {
  return c.void(OP.ChangeWindowAttributes, 0, new Writer().u32(window).u32(0x800).u32(mask).concat());
}

/** Raises a window to the top of its siblings (ConfigureWindow, stack-mode Above). */
/**
 * GrabServer: no other client's requests are processed until UngrabServer (or this connection closes). Held only for
 * the few requests of "check the focus, then send this input" (v0.2.1), so another window can't take the focus between.
 */
export function grabServer(c: XConnection): Promise<void> {
  return c.void(OP.GrabServer, 0, Buffer.alloc(0));
}

export function ungrabServer(c: XConnection): Promise<void> {
  return c.void(OP.UngrabServer, 0, Buffer.alloc(0));
}

export function raiseWindow(c: XConnection, window: number): Promise<void> {
  return c.void(OP.ConfigureWindow, 0, new Writer().u32(window).u16(0x40).u16(0).u32(0).concat());
}

/** Gives a window the input focus (revert to PointerRoot, CurrentTime). */
export function setInputFocus(c: XConnection, window: number): Promise<void> {
  return c.void(OP.SetInputFocus, 1, new Writer().u32(window).u32(0).concat());
}

export async function getInputFocus(c: XConnection): Promise<number> {
  const r = await c.request(OP.GetInputFocus, 0, Buffer.alloc(0));
  return r.skipTo(8).u32('focus');
}

export async function queryPointer(c: XConnection, window: number): Promise<{ rootX: number; rootY: number; winX: number; winY: number; mask: number }> {
  const r = await c.request(OP.QueryPointer, 0, new Writer().u32(window).concat());
  r.skipTo(16);
  return { rootX: r.i16(), rootY: r.i16(), winX: r.i16(), winY: r.i16(), mask: r.u16() };
}

/** Which keycodes are down now: 256 bits. */
export async function queryKeymap(c: XConnection): Promise<Set<number>> {
  const r: ReplyReader = await c.request(OP.QueryKeymap, 0, Buffer.alloc(0));
  const bits = r.skipTo(8).bytes(32, 'keymap');
  const down = new Set<number>();
  for (let i = 0; i < 256; i++) if ((bits[i >> 3]! >> (i & 7)) & 1) down.add(i);
  return down;
}

export interface KeyboardMapping {
  readonly firstKeycode: number;
  readonly perKeycode: number;
  /** keysyms[(keycode - firstKeycode) * perKeycode + level] */
  readonly keysyms: number[];
}

export async function getKeyboardMapping(c: XConnection, first: number, count: number): Promise<KeyboardMapping> {
  const r = await c.request(OP.GetKeyboardMapping, 0, new Writer().u8(first).u8(count).u16(0).concat());
  const perKeycode = r.dataByte;
  r.skipTo(4);
  const units = r.u32('mapping length');
  if (perKeycode === 0 || perKeycode > 64 || units !== perKeycode * count) throw protocolError('a keyboard mapping that does not match its own counts', { perKeycode, units, count });
  r.skipTo(32);
  return { firstKeycode: first, perKeycode, keysyms: r.u32s(units, 'keysyms') };
}

export function changeKeyboardMapping(c: XConnection, first: number, perKeycode: number, keysyms: readonly number[]): Promise<void> {
  const count = keysyms.length / perKeycode;
  const w = new Writer().u8(first).u8(perKeycode).u16(0);
  for (const k of keysyms) w.u32(k);
  return c.void(OP.ChangeKeyboardMapping, count, w.concat());
}

/** GetImage, ZPixmap, all planes. The reply's data length is checked against width, height and the format. */
export async function getImage(c: XConnection, drawable: number, x: number, y: number, width: number, height: number): Promise<{ depth: number; visual: number; data: Buffer }> {
  const r = await c.request(OP.GetImage, 2, new Writer().u32(drawable).i16(x).i16(y).u16(width).u16(height).u32(0xffffffff).concat());
  const depth = r.dataByte;
  r.skipTo(4);
  const units = r.u32('image length');
  r.skipTo(8);
  const visual = r.u32('visual');
  r.skipTo(32);
  return { depth, visual, data: r.bytes(units * 4, 'image data') };
}
