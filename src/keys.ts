// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

/* Key names (one fixed, portable set), mapped to X keysyms. Backend-neutral: a keysym is
 * also a convenient portable key identity for later backends. */

export const MODIFIER_KEYS = ['Ctrl', 'Alt', 'Shift', 'Meta'] as const;
export type ModifierKey = (typeof MODIFIER_KEYS)[number];

export const NAMED_KEYS = [
  ...MODIFIER_KEYS,
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'Insert',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
] as const;
export type NamedKey = (typeof NAMED_KEYS)[number];

const NAMED_KEYSYM: Readonly<Record<NamedKey, number>> = {
  Ctrl: 0xffe3, // Control_L
  Alt: 0xffe9, // Alt_L
  Shift: 0xffe1, // Shift_L
  Meta: 0xffeb, // Super_L
  Enter: 0xff0d,
  Tab: 0xff09,
  Escape: 0xff1b,
  Backspace: 0xff08,
  Delete: 0xffff,
  Space: 0x0020,
  Insert: 0xff63,
  ArrowUp: 0xff52,
  ArrowDown: 0xff54,
  ArrowLeft: 0xff51,
  ArrowRight: 0xff53,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  F1: 0xffbe, F2: 0xffbf, F3: 0xffc0, F4: 0xffc1, F5: 0xffc2, F6: 0xffc3,
  F7: 0xffc4, F8: 0xffc5, F9: 0xffc6, F10: 0xffc7, F11: 0xffc8, F12: 0xffc9,
};

/** A raw keysym, for keys outside the named set: `keysym:0x1008ff13`. */
const RAW = /^keysym:0x([0-9a-f]{1,8})$/i;

export const isModifier = (k: string): k is ModifierKey => (MODIFIER_KEYS as readonly string[]).includes(k);

/** The keysym for a key name, one printable character, or `keysym:0x…`; null when it is none of those. */
export function keysymForKey(key: string): number | null {
  if (Object.hasOwn(NAMED_KEYSYM, key)) return NAMED_KEYSYM[key as NamedKey];
  const raw = RAW.exec(key);
  if (raw !== null) {
    const v = Number.parseInt(raw[1]!, 16);
    return v > 0 && v <= 0x1fffffff ? v : null;
  }
  const chars = [...key];
  if (chars.length === 1) return keysymForChar(chars[0]!);
  return null;
}

/** The keysym for one character of text: Latin-1 directly, everything else as a Unicode keysym. */
export function keysymForChar(ch: string): number | null {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;
  if (ch === '\n' || ch === '\r') return 0xff0d;
  if (ch === '\t') return 0xff09;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return null; // control characters aren't typed
  if (cp <= 0xff) return cp;
  if (cp > 0x10ffff) return null;
  return 0x01000000 | cp;
}

/**
 * Paste is refused on every backend: a chord or key that pastes. Ctrl+V, Ctrl+Shift+V and
 * Shift+Insert. The middle click (which pastes PRIMARY on X) is refused where clicks are checked.
 */
export function isPasteChord(keys: readonly string[]): boolean {
  // By keysym, so `keysym:0x76` with Ctrl, or a right-hand modifier, can't get around it.
  const syms = new Set(keys.map((k) => keysymForKey(k)).filter((s): s is number => s !== null));
  const ctrl = syms.has(0xffe3) || syms.has(0xffe4);
  const shift = syms.has(0xffe1) || syms.has(0xffe2);
  if (ctrl && (syms.has(0x76) || syms.has(0x56))) return true; // Ctrl+V, Ctrl+Shift+V
  if (shift && (syms.has(0xff63) || syms.has(0xff9e))) return true; // Shift+Insert (and keypad Insert)
  if (syms.has(PASTE_KEYSYM)) return true; // a keyboard's own Paste key
  return false;
}

/** XF86Paste. */
const PASTE_KEYSYM = 0x1008ff6d;
