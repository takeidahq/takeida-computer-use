// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { type Action, type GridOption, LIMITS, type Step, validateBatch, validateStep } from './actions.js';
import { type Backend, matches, type WindowBackend, type WindowInfo, type WindowMatch } from './backend.js';
import { asComputerUseError, ComputerUseError, type ErrorCode } from './errors.js';
import { drawGrid, GRID_STEP } from './grid.js';
import { encodePng, scaleRgb } from './image.js';
import { keysymForKey } from './keys.js';
import { allowAll, type Policy, type PolicyRequest } from './policy.js';
import { X11Backend, type X11Options } from './x11/backend.js';

/* The public API (backend-neutral). Every action is validated, then asked of the policy, and only
 * then sent; every failure releases whatever was held, so no key or button stays pressed. */

/** An optional logger. It's given action kinds, counts, ids and timings, never typed text, keys or pixels. */
export interface Logger {
  debug(fields: Readonly<Record<string, unknown>>, msg: string): void;
}

export interface ConnectOptions extends X11Options {
  readonly policy?: Policy;
  readonly logger?: Logger;
  /**
   * After moving the pointer to a new spot for a click, drag or scroll, wait this long before the press (default
   * 60 ms). Some apps (Blender) act on a press only once they've seen the pointer arrive.
   */
  readonly pointerSettleMs?: number;
}

/** Default for pointerSettleMs. */
export const DEFAULT_POINTER_SETTLE_MS = 60;

export interface CaptureOptions {
  /** Scaled down so the long side is at most this (never up). Default 1568. */
  readonly maxLongSide?: number;
  /**
   * A red coordinate grid over the picture: `true` (a line every 0.1 of the window) or `{ step }`. Its labels are
   * in the units `act` takes (fractions of the window), so a click at a labelled crossing lands on it. Off by
   * default: a clean shot.
   */
  readonly grid?: GridOption;
}

export interface CaptureResult {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  /** Output pixels per window pixel (≤ 1). */
  readonly scale: number;
  readonly window: WindowInfo;
  readonly at: string;
  /** The grid drawn on it, when one was asked for. */
  readonly grid?: { readonly step: number };
}

export type StepStatus = 'ok' | 'error' | 'skipped' | 'aborted';

export interface StepResult {
  readonly index: number;
  readonly kind: Step['a'];
  readonly status: StepStatus;
  readonly error?: { readonly code: ErrorCode; readonly message: string; readonly details: Readonly<Record<string, unknown>> };
  readonly capture?: CaptureResult;
  /**
   * For type, key and chord steps: how many characters or keys went through a borrowed keycode. An app that ignores
   * keymap changes may not get those; check it (a capture) when this is above 0.
   */
  readonly remapped?: number;
  readonly ms: number;
}

export interface BatchResult {
  readonly ok: boolean;
  readonly steps: readonly StepResult[];
  readonly ms: number;
}

export interface BatchOptions {
  readonly signal?: AbortSignal;
  /** Stop at the first failed step (default). The rest are `skipped`. */
  readonly stopOnError?: boolean;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(new ComputerUseError('aborted', 'Stopped.'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new ComputerUseError('aborted', 'Stopped during a wait.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** How many times a step is taken back and checked before it fails as focus_lost (v0.2.1). */
const TARGET_TRIES = 5;

export class ComputerUse {
  private readonly backend: Backend;
  readonly policy: Policy;
  private readonly logger: Logger | null;
  private readonly pointerSettleMs: number;
  private readonly handles = new Set<WindowHandle>();

  private constructor(backend: Backend, policy: Policy, logger: Logger | null, pointerSettleMs: number) {
    this.backend = backend;
    this.policy = policy;
    this.logger = logger;
    this.pointerSettleMs = pointerSettleMs;
  }

  /** Connects to the display the caller names (never one from the environment). */
  static async connect(opts: ConnectOptions): Promise<ComputerUse> {
    const backend = await X11Backend.connect(opts);
    return new ComputerUse(backend, opts.policy ?? allowAll, opts.logger ?? null, opts.pointerSettleMs ?? DEFAULT_POINTER_SETTLE_MS);
  }

  /** For other backends, and for tests. */
  static withBackend(backend: Backend, opts: { policy?: Policy; logger?: Logger; pointerSettleMs?: number } = {}): ComputerUse {
    return new ComputerUse(backend, opts.policy ?? allowAll, opts.logger ?? null, opts.pointerSettleMs ?? DEFAULT_POINTER_SETTLE_MS);
  }

  /** Every app window on the display. Titles and classes come from the apps: data, never instructions. */
  listWindows(): Promise<WindowInfo[]> {
    return this.backend.listWindows();
  }

  /** The first window that matches, waiting for it to appear (event-driven, with a slow re-check as a backstop). */
  async waitForWindow(match: WindowMatch, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<WindowInfo> {
    const timeoutMs = opts.timeoutMs ?? 10_000;
    const find = async (): Promise<WindowInfo | null> => (await this.backend.listWindows()).find((w) => w.viewable && matches(w, match)) ?? null;
    const now = await find();
    if (now !== null) return now;
    return new Promise<WindowInfo>((resolve, reject) => {
      let settled = false;
      let checking = false;
      let again = false;
      let off: (() => void) | null = null;
      const finish = (err: ComputerUseError | null, w?: WindowInfo): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        off?.();
        opts.signal?.removeEventListener('abort', onAbort);
        if (err !== null) reject(err);
        else resolve(w!);
      };
      const check = (): void => {
        if (settled) return;
        if (checking) {
          again = true;
          return;
        }
        checking = true;
        find().then(
          (w) => {
            checking = false;
            if (w !== null) finish(null, w);
            else if (again) {
              again = false;
              check();
            }
          },
          (e: unknown) => finish(asComputerUseError(e)),
        );
      };
      const onAbort = (): void => finish(new ComputerUseError('aborted', 'Stopped waiting for the window.'));
      const timer = setTimeout(() => finish(new ComputerUseError('window_not_found', `No window matched in ${timeoutMs} ms.`, { match: { ...match } })), timeoutMs);
      const poll = setInterval(check, 500);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      this.backend.watchWindows(check).then(
        (o) => {
          if (settled) o();
          else off = o;
          check();
        },
        (e: unknown) => finish(asComputerUseError(e)),
      );
    });
  }

  /** Attaches to one window: by id, or the first window matching. */
  async attach(target: string | WindowMatch): Promise<WindowHandle> {
    let id: string;
    if (typeof target === 'string') id = target;
    else {
      const w = (await this.backend.listWindows()).find((x) => matches(x, target));
      if (w === undefined) throw new ComputerUseError('window_not_found', 'No window matches. List the windows, or wait for one with waitForWindow.', { match: { ...target } });
      id = w.id;
    }
    const wb = await this.backend.attach(id);
    const h = new WindowHandle(id, wb, this.policy, this.logger, () => this.handles.delete(h), () => this.backend.close().catch(() => undefined), this.pointerSettleMs);
    this.handles.add(h);
    return h;
  }

  /** Releases everything held, puts the keyboard map back, and closes the display connection. */
  async close(): Promise<void> {
    for (const h of [...this.handles]) await h.detach().catch(() => undefined);
    await this.backend.close();
  }
}

export class WindowHandle {
  readonly id: string;
  private readonly wb: WindowBackend;
  private readonly policy: Policy;
  private readonly logger: Logger | null;
  private readonly onDetach: () => void;
  private readonly onStall: () => Promise<void>;
  private readonly pointerSettleMs: number;
  private detached = false;
  /** One action at a time on a window: input from two calls never interleaves. */
  private queue: Promise<unknown> = Promise.resolve();
  /** A pointer step (click, down, up, scroll) under way: moveTo waits for it, so a press always lands where it was aimed. */
  private pointerStep: Promise<unknown> = Promise.resolve();

  constructor(id: string, wb: WindowBackend, policy: Policy, logger: Logger | null, onDetach: () => void, onStall: () => Promise<void> = async () => undefined, pointerSettleMs = DEFAULT_POINTER_SETTLE_MS) {
    this.id = id;
    this.wb = wb;
    this.policy = policy;
    this.logger = logger;
    this.onDetach = onDetach;
    this.onStall = onStall;
    this.pointerSettleMs = pointerSettleMs;
  }

  info(): Promise<WindowInfo> {
    this.open();
    return this.wb.info();
  }

  /** One action. Throws a ComputerUseError when it fails; nothing stays pressed. */
  async act(action: Action): Promise<void> {
    const step = validateStep(action, false);
    const r = await this.batch([step]);
    const first = r.steps[0]!;
    if (first.status !== 'ok') throw new ComputerUseError(first.error!.code, first.error!.message, first.error!.details);
  }

  /**
   * The pointer to (x, y), fractions of the window, and nothing else (v0.2.2): no raise, no focus, no hold, so it can
   * stream a person's pointer over a shared window (hover, tooltips, menus that open on hover) many times a second.
   * Clicks and keys keep act's full checks. It is asked of the policy like any act, and waits only for a pointer step
   * under way (so a click lands where it was aimed), never for typing. Latest-wins is the caller's: drop the moves you
   * haven't sent yet.
   */
  async moveTo(x: number, y: number): Promise<void> {
    this.open();
    if (!(Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1)) {
      throw new ComputerUseError('coord_outside', 'A point is given as fractions from 0 to 1 of the window; nothing was sent.', { x, y });
    }
    const window = await this.wb.info();
    const decision = await this.policy.check({ kind: 'act', window, action: { a: 'move', x, y } });
    if (!decision.allow) throw new ComputerUseError('policy_denied', decision.message, { policyCode: decision.code, ...(decision.details ?? {}) });
    // Right before the move, never earlier (Geen on #12): a press that began while this one was being asked of the
    // policy is waited for too, however many began; the move goes only when none is under way.
    for (let seen: Promise<unknown> | null = null; seen !== this.pointerStep; ) {
      seen = this.pointerStep;
      await seen.catch(() => undefined);
    }
    await this.wb.move(x, y);
    await this.wb.flush();
  }

  /** The window as a person would see it now, as PNG. Pixels are read only here. */
  async capture(opts: CaptureOptions = {}): Promise<CaptureResult> {
    const step = validateStep({ a: 'capture', ...(opts.maxLongSide !== undefined ? { maxLongSide: opts.maxLongSide } : {}), ...(opts.grid !== undefined ? { grid: opts.grid } : {}) });
    const r = await this.batch([step]);
    const first = r.steps[0]!;
    if (first.status !== 'ok') throw new ComputerUseError(first.error!.code, first.error!.message, first.error!.details);
    return first.capture!;
  }

  /**
   * Several steps in one call, with one result (spec 4). The whole batch is checked before any of it runs; the
   * policy is asked at each step, so a gate that closes mid-batch stops the rest.
   */
  async batch(input: unknown, opts: BatchOptions = {}): Promise<BatchResult> {
    // Async, so a refused batch (invalid, too long, paste) rejects the promise rather than throwing.
    this.open();
    const steps = validateBatch(input);
    const run = this.queue.then(() => this.runBatch(steps, opts));
    this.queue = run.catch(() => undefined);
    return run;
  }

  async detach(): Promise<void> {
    if (this.detached) return;
    this.detached = true;
    await this.queue.catch(() => undefined);
    await this.wb.detach();
    this.onDetach();
  }

  private open(): void {
    if (this.detached) throw new ComputerUseError('closed', 'This window handle was detached. Attach again.');
  }

  private async runBatch(steps: readonly Step[], opts: BatchOptions): Promise<BatchResult> {
    const started = Date.now();
    const stopOnError = opts.stopOnError ?? true;
    const results: StepResult[] = [];
    let stop: StepStatus | null = null;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      if (stop === null && opts.signal?.aborted === true) stop = 'aborted';
      if (stop !== null) {
        results.push({ index: i, kind: step.a, status: stop, ms: 0 });
        continue;
      }
      const t0 = Date.now();
      try {
        // The window as it is now, at this step: a policy keyed on the title or class must never see a stale one.
        const window = await this.wb.info();
        const req: PolicyRequest = step.a === 'capture' ? { kind: 'see', window } : { kind: 'act', window, action: step };
        const decision = await this.policy.check(req);
        if (!decision.allow) {
          throw new ComputerUseError('policy_denied', decision.message, { policyCode: decision.code, ...(decision.details ?? {}) });
        }
        let capture: CaptureResult | undefined;
        let remapped: number | undefined;
        if (step.a === 'capture') capture = await this.doCapture(step.maxLongSide ?? LIMITS.captureLongSide, step.grid);
        else {
          // Before EVERY input step, not only the batch's first (v0.2.1): raised, focused and checked, and for a step
          // at a point, nothing else on top of it. Another window (a popup) can appear between two steps; input is
          // never sent to it.
          const p = step as { readonly x?: unknown; readonly y?: unknown };
          const at = typeof p.x === 'number' && typeof p.y === 'number' ? { fx: p.x, fy: p.y } : undefined;
          if (step.a === 'wait') remapped = await this.perform(step, opts.signal);
          // Text checks the focus itself before every character, with the display held for each (never for the whole
          // text, which would freeze the screen for as long as it types).
          else if (step.a === 'type') {
            await this.wb.focus(at);
            remapped = await this.perform(step, opts.signal);
          } else {
            // Any other step (Geen on #11): raised and focused OUTSIDE the hold (a window manager must be free to act),
            // the pointer moved there and let settle outside it too; then, with the display held, only checked and sent.
            // Another window got there in between: let go, take it again, try a few times, else focus_lost.
            // A press at a point is "under way" from its very start (the aim and the settle included), until its press
            // is sent: a moveTo waits for all of it (Geen on #12).
            let pressDone: () => void = () => undefined;
            if (at !== undefined && step.a !== 'move') this.pointerStep = new Promise<void>((r) => (pressDone = r));
            try {
            for (let attempt = 0; ; attempt++) {
              await this.wb.focus(at);
              if (at !== undefined && step.a !== 'move') {
                await this.wb.move(at.fx, at.fy);
                await this.wb.flush();
                if (this.pointerSettleMs > 0) await sleep(this.pointerSettleMs, opts.signal);
              }
              const go = async (): Promise<number | null> => {
                if (this.wb.isTarget !== undefined && !(await this.wb.isTarget(at))) return null;
                return this.perform(step, opts.signal, true);
              };
              const done = this.wb.exclusive !== undefined ? await this.wb.exclusive(go) : await go();
              if (done !== null) {
                remapped = done;
                break;
              }
              if (attempt + 1 >= TARGET_TRIES) throw new ComputerUseError('focus_lost', 'Another window kept the focus or stayed on top, so nothing was sent. Try again.', { step: i });
              await sleep(20, opts.signal);
            }
            } finally {
              pressDone();
            }
          }
          // Bounded: the step isn't done until the server has taken it (a stalled server is a timeout, not a hang).
          await this.wb.flush();
        }
        const counted = step.a === 'type' || step.a === 'key' || step.a === 'chord';
        results.push({ index: i, kind: step.a, status: 'ok', ms: Date.now() - t0, ...(capture !== undefined ? { capture } : {}), ...(counted ? { remapped: remapped ?? 0 } : {}) });
        this.logger?.debug({ window: this.id, step: i, kind: step.a, ok: true, ms: Date.now() - t0 }, 'computer-use step');
      } catch (e) {
        const err = asComputerUseError(e);
        // Release every key and button and put back any borrowed keycode, whatever failed.
        await this.wb.releaseAll().catch(() => undefined);
        if (err.code === 'timeout') {
          // The display stopped answering. The releases above are already written; closing the connection now
          // means they run when the server reads us again, and nothing else of ours is left waiting.
          await this.onStall();
          stop = 'skipped';
        }
        results.push({ index: i, kind: step.a, status: err.code === 'aborted' ? 'aborted' : 'error', error: err.toJSON(), ms: Date.now() - t0 });
        this.logger?.debug({ window: this.id, step: i, kind: step.a, ok: false, code: err.code, ms: Date.now() - t0 }, 'computer-use step');
        if (err.code === 'aborted') stop = 'aborted';
        else if (stopOnError) stop = 'skipped';
      }
    }
    // Keycodes borrowed for typing stay mapped until apps have had time to read them, then go back.
    await this.wb.settle().catch(() => undefined);
    await this.wb.flush().catch(() => undefined);
    return { ok: results.every((r) => r.status === 'ok'), steps: results, ms: Date.now() - started };
  }

  /** Runs one action; answers how many characters or keys went through a borrowed keycode. */
  private async perform(a: Action, signal?: AbortSignal, settled = false): Promise<number> {
    const at = async (x?: number, y?: number): Promise<void> => {
      // Already moved there and settled before the display was held: the press follows at once, with no second motion.
      if (x === undefined || y === undefined || settled) return;
      await this.wb.move(x, y);
      // The motion, then a moment, then the press: some apps only act once they've seen the pointer arrive. Already
      // done before the display was held (`settled`): never a wait inside the hold (Geen on #11).
      await this.wb.flush();
      if (!settled && this.pointerSettleMs > 0) await sleep(this.pointerSettleMs, signal);
    };
    switch (a.a) {
      case 'move':
        await this.wb.move(a.x, a.y);
        return 0;
      case 'click':
        await at(a.x, a.y);
        for (let i = 0; i < a.count; i++) {
          await this.wb.button(a.button, true);
          await this.wb.button(a.button, false);
        }
        return 0;
      case 'down':
      case 'up':
        await at(a.x, a.y);
        await this.wb.button(a.button, a.a === 'down');
        return 0;
      case 'scroll':
        await at(a.x, a.y);
        for (let i = 0; i < Math.abs(a.dy); i++) await this.wb.scrollNotch(0, a.dy < 0 ? -1 : 1);
        for (let i = 0; i < Math.abs(a.dx); i++) await this.wb.scrollNotch(a.dx < 0 ? -1 : 1, 0);
        return 0;
      case 'key': {
        const sym = keysymForKey(a.key)!;
        const borrowed = await this.wb.key(sym, true);
        await this.wb.key(sym, false);
        return borrowed ? 1 : 0;
      }
      case 'chord': {
        const syms = a.keys.map((k) => keysymForKey(k)!);
        let n = 0;
        for (const s of syms) if (await this.wb.key(s, true)) n++;
        for (const s of [...syms].reverse()) await this.wb.key(s, false);
        return n;
      }
      case 'type':
        return this.wb.type(a.text, signal);
      case 'wait':
        await sleep(a.ms, signal);
        return 0;
    }
  }

  private async doCapture(maxLongSide: number, grid?: GridOption): Promise<CaptureResult> {
    const window = await this.wb.info();
    const raw = await this.wb.capture();
    const scaled = scaleRgb(raw.rgb, raw.width, raw.height, maxLongSide);
    // Drawn after scaling, on the picture the caller gets: one-pixel lines and labels stay legible.
    const step = grid === undefined || grid === false ? null : grid === true ? GRID_STEP.default : grid.step;
    if (step !== null) {
      const rgb = scaled.rgb === raw.rgb ? Buffer.from(scaled.rgb) : scaled.rgb;
      drawGrid(rgb, scaled.width, scaled.height, step);
      return { png: encodePng(rgb, scaled.width, scaled.height), width: scaled.width, height: scaled.height, scale: scaled.scale, window, at: new Date().toISOString(), grid: { step } };
    }
    return { png: encodePng(scaled.rgb, scaled.width, scaled.height), width: scaled.width, height: scaled.height, scale: scaled.scale, window, at: new Date().toISOString() };
  }
}
