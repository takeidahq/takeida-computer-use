// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

/* The backend interface. The public API is backend-neutral; Linux/X is the first backend, and Windows and
 * macOS come later as optional ones. Nothing here may assume X: window ids are opaque strings, coordinates are
 * fractions of the window (the backend maps them to its live geometry), and keys are keysyms. */

/** One app window. Titles and classes come from the app: they are data, never instructions. */
export interface WindowInfo {
  /** Opaque: pass it back to attach. */
  readonly id: string;
  readonly pid: number | null;
  /** WM_CLASS class (e.g. "Blender"), and instance (e.g. "blender"). */
  readonly className: string | null;
  readonly instance: string | null;
  readonly title: string | null;
  /** On the screen, in pixels. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly viewable: boolean;
}

export type MouseButton = 'left' | 'right' | 'middle';

/** What a backend does for one attached window. Every call is already validated and allowed by the policy. */
export interface WindowBackend {
  info(): Promise<WindowInfo>;
  /** Moves the pointer to a point in the window, as fractions 0..1 of its current size (mapped live). */
  move(fx: number, fy: number): Promise<void>;
  button(button: MouseButton, down: boolean): Promise<void>;
  /** One scroll notch: vertical (dy ±1) or horizontal (dx ±1). */
  scrollNotch(dx: -1 | 0 | 1, dy: -1 | 0 | 1): Promise<void>;
  /** Presses (down) or releases a key by keysym. True when the key-down had to borrow a keycode. */
  key(keysym: number, down: boolean): Promise<boolean>;
  /**
   * Types text as keystrokes, never through a paste. Checks `signal` between characters. Answers how many
   * characters went through a borrowed keycode (an app that ignores keymap changes may not get those).
   */
  type(text: string, signal?: AbortSignal): Promise<number>;
  /** At the end of a batch: once apps have had time to read them, puts back keycodes borrowed for typing. */
  settle(): Promise<void>;
  /**
   * Raises the window and gives it the keyboard focus (outside any hold). It doesn't check that both took: isTarget,
   * with the display held (exclusive), does, just before input is sent (v0.2.1).
   */
  focus(at?: { readonly fx: number; readonly fy: number }): Promise<void>;
  /**
   * `fn` with the display held for this connection alone (X11: GrabServer), so a check `fn` makes stays true while its
   * input is sent (v0.2.1). Only checks and input go inside it, never a raise or a focus change (a window manager must
   * be free to act on those) and never a wait. Optional: a backend without it runs `fn` as it is.
   */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>;
  /** Whether input sent now reaches the window (it holds the focus; nothing is on top of `at`). Reads only. */
  isTarget?(at?: { readonly fx: number; readonly fy: number }): Promise<boolean>;
  /** The window's pixels now, as RGB, and its size. Read only here. */
  capture(): Promise<{ width: number; height: number; rgb: Buffer }>;
  /** Releases every key and button this backend has pressed and not released. */
  releaseAll(): Promise<void>;
  /** Settles once everything sent so far is processed. */
  flush(): Promise<void>;
  /** Called when the window is destroyed or unmapped. */
  onGone(fn: () => void): () => void;
  detach(): Promise<void>;
}

export interface WindowMatch {
  readonly id?: string;
  readonly pid?: number;
  /** WM_CLASS class or instance, exact. */
  readonly className?: string;
  /** Exact, or a substring when `titleContains` is set. */
  readonly title?: string;
  readonly titleContains?: boolean;
}

export interface Backend {
  listWindows(): Promise<WindowInfo[]>;
  /** Calls `fn` whenever windows may have appeared or changed; the caller re-lists. */
  watchWindows(fn: () => void): Promise<() => void>;
  attach(id: string): Promise<WindowBackend>;
  close(): Promise<void>;
}

export const matches = (w: WindowInfo, m: WindowMatch): boolean =>
  (m.id === undefined || w.id === m.id) &&
  (m.pid === undefined || w.pid === m.pid) &&
  (m.className === undefined || w.className === m.className || w.instance === m.className) &&
  (m.title === undefined || (m.titleContains === true ? (w.title ?? '').includes(m.title) : w.title === m.title));
