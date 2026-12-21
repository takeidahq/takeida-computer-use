// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { ComputerUseError } from './errors.js';
import { GRID_STEP } from './grid.js';
import { isPasteChord, keysymForKey } from './keys.js';

/* Normalised actions: plain JSON, the same shapes for an agent's tool and a person's input on a call.
 * Coordinates are fractions 0..1 of the attached window's area. Validation is strict: an unknown field, a wrong
 * type or a value past a limit is refused before anything is sent. */

export const LIMITS = {
  /** Characters in one `type`. */
  textChars: 2_000,
  /** Steps in one batch. */
  batchSteps: 50,
  /** One `wait`. */
  waitMs: 10_000,
  /** All waits in one batch together. */
  batchWaitMs: 30_000,
  /** Notches in one `scroll`, each way. */
  scrollNotches: 100,
  /** Keys in one chord. */
  chordKeys: 5,
  /** A capture's source size, each side, in pixels. */
  captureSide: 4096,
  /** A capture's output long side by default (scaled down to it, never up). */
  captureLongSide: 1568,
} as const;

export type Button = 'left' | 'right' | 'middle';

export type Action =
  | { readonly a: 'move'; readonly x: number; readonly y: number }
  | { readonly a: 'click'; readonly button: Button; readonly count: 1 | 2; readonly x?: number; readonly y?: number }
  | { readonly a: 'down'; readonly button: Button; readonly x?: number; readonly y?: number }
  | { readonly a: 'up'; readonly button: Button; readonly x?: number; readonly y?: number }
  | { readonly a: 'scroll'; readonly dx: number; readonly dy: number; readonly x?: number; readonly y?: number }
  | { readonly a: 'key'; readonly key: string }
  | { readonly a: 'chord'; readonly keys: readonly string[] }
  | { readonly a: 'type'; readonly text: string }
  | { readonly a: 'wait'; readonly ms: number };

/** A coordinate grid over a capture: `true` (a line every 0.1) or a step (a fraction from 0.02 to 0.5). */
export type GridOption = boolean | { readonly step: number };

export interface CaptureStep {
  readonly a: 'capture';
  readonly maxLongSide?: number;
  /** Red lines every `step` of the window, labelled in the units `act` takes. Off by default (a clean shot). */
  readonly grid?: GridOption;
}

export type Step = Action | CaptureStep;

const FIELDS: Readonly<Record<Step['a'], readonly string[]>> = {
  move: ['a', 'x', 'y'],
  click: ['a', 'button', 'count', 'x', 'y'],
  down: ['a', 'button', 'x', 'y'],
  up: ['a', 'button', 'x', 'y'],
  scroll: ['a', 'dx', 'dy', 'x', 'y'],
  key: ['a', 'key'],
  chord: ['a', 'keys'],
  type: ['a', 'text'],
  wait: ['a', 'ms'],
  capture: ['a', 'maxLongSide', 'grid'],
};

const invalid = (problems: string[]): ComputerUseError =>
  new ComputerUseError('invalid_action', `This action isn't valid: ${problems.join('; ')}.`, { problems });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isFraction = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const BUTTONS: readonly string[] = ['left', 'right', 'middle'];

/** Checks one step and returns it typed, or throws invalid_action (or a limit's own code). Paste is refused here. */
export function validateStep(input: unknown, allowCapture = true): Step {
  if (!isObj(input)) throw invalid(['a step must be an object']);
  const a = input['a'];
  if (typeof a !== 'string' || !Object.hasOwn(FIELDS, a) || (a === 'capture' && !allowCapture)) {
    throw invalid([`unknown action "${String(a)}"; one of ${Object.keys(FIELDS).filter((k) => allowCapture || k !== 'capture').join(', ')}`]);
  }
  const kind = a as Step['a'];
  const problems: string[] = [];
  for (const k of Object.keys(input)) if (!FIELDS[kind].includes(k)) problems.push(`unknown field "${k}"`);
  const xy = (required: boolean): void => {
    const hasX = input['x'] !== undefined;
    const hasY = input['y'] !== undefined;
    if (required || hasX || hasY) {
      if (!isFraction(input['x'])) problems.push('x must be a number from 0 to 1 (a fraction of the window width)');
      if (!isFraction(input['y'])) problems.push('y must be a number from 0 to 1 (a fraction of the window height)');
    }
  };
  const button = (): void => {
    if (typeof input['button'] !== 'string' || !BUTTONS.includes(input['button'])) problems.push('button must be left, right or middle');
  };
  switch (kind) {
    case 'move':
      xy(true);
      break;
    case 'click':
      button();
      if (input['count'] !== 1 && input['count'] !== 2) problems.push('count must be 1 or 2');
      xy(false);
      break;
    case 'down':
    case 'up':
      button();
      xy(false);
      break;
    case 'scroll': {
      for (const f of ['dx', 'dy'] as const) {
        const v = input[f];
        if (!isInt(v) || Math.abs(v) > LIMITS.scrollNotches) problems.push(`${f} must be a whole number of notches, at most ${LIMITS.scrollNotches} each way`);
      }
      if (input['dx'] === 0 && input['dy'] === 0) problems.push('a scroll needs dx or dy');
      xy(false);
      break;
    }
    case 'key':
      if (typeof input['key'] !== 'string' || keysymForKey(input['key']) === null) {
        throw new ComputerUseError('key_unknown', `"${String(input['key'])}" isn't a key. Use a key name (Enter, Tab, Ctrl, F5, …), one character, or keysym:0x….`, { key: input['key'] });
      }
      break;
    case 'chord': {
      const keys = input['keys'];
      if (!Array.isArray(keys) || keys.length < 2 || keys.length > LIMITS.chordKeys || !keys.every((k) => typeof k === 'string')) {
        problems.push(`keys must be a list of 2 to ${LIMITS.chordKeys} key names`);
        break;
      }
      const unknown = keys.find((k) => keysymForKey(k) === null);
      if (unknown !== undefined) throw new ComputerUseError('key_unknown', `"${unknown}" isn't a key.`, { key: unknown });
      break;
    }
    case 'type': {
      const text = input['text'];
      if (typeof text !== 'string' || text.length === 0) problems.push('text must be a non-empty string');
      else if ([...text].length > LIMITS.textChars) throw new ComputerUseError('text_too_long', `Type at most ${LIMITS.textChars} characters at once; split longer text over several steps.`, { max: LIMITS.textChars });
      break;
    }
    case 'wait': {
      const ms = input['ms'];
      if (!isInt(ms) || ms < 0) problems.push('ms must be a whole number of milliseconds');
      else if (ms > LIMITS.waitMs) throw new ComputerUseError('wait_too_long', `A wait is at most ${LIMITS.waitMs} ms.`, { max: LIMITS.waitMs });
      break;
    }
    case 'capture': {
      const m = input['maxLongSide'];
      if (m !== undefined && (!isInt(m) || m < 16 || m > LIMITS.captureSide)) problems.push(`maxLongSide must be a whole number from 16 to ${LIMITS.captureSide}`);
      const g = input['grid'];
      if (g !== undefined && typeof g !== 'boolean') {
        const step = isObj(g) && Object.keys(g).every((k) => k === 'step') ? g['step'] : undefined;
        if (typeof step !== 'number' || !Number.isFinite(step) || step < GRID_STEP.min || step > GRID_STEP.max) {
          problems.push(`grid must be true, false, or { step } with step a fraction from ${GRID_STEP.min} to ${GRID_STEP.max}`);
        }
      }
      break;
    }
  }
  if (problems.length > 0) throw invalid(problems);
  const step = input as unknown as Step;
  refusePaste(step);
  return step;
}

/** Paste is refused on every backend: paste chords and keys, and the middle button (X's PRIMARY paste). */
export function refusePaste(step: Step): void {
  const refuse = (what: string): never => {
    throw new ComputerUseError('paste_refused', `Pasting is never done by this SDK (${what}). Type the text instead.`, { action: step.a });
  };
  if ((step.a === 'click' || step.a === 'down' || step.a === 'up') && step.button === 'middle') refuse('the middle button pastes on Linux');
  if (step.a === 'chord' && isPasteChord(step.keys)) refuse('that key combination pastes');
  if (step.a === 'key' && isPasteChord([step.key])) refuse('that key pastes');
}

/** Checks a whole batch before any of it runs: the step count, every step, and the total of its waits. */
export function validateBatch(input: unknown): Step[] {
  if (!Array.isArray(input)) throw invalid(['a batch must be a list of steps']);
  if (input.length === 0) throw invalid(['a batch needs at least one step']);
  if (input.length > LIMITS.batchSteps) {
    throw new ComputerUseError('batch_too_long', `A batch is at most ${LIMITS.batchSteps} steps; this one has ${input.length}. Split it.`, { max: LIMITS.batchSteps, steps: input.length });
  }
  const steps = input.map((s, i) => {
    try {
      return validateStep(s);
    } catch (e) {
      if (e instanceof ComputerUseError) throw new ComputerUseError(e.code, `Step ${i}: ${e.message}`, { ...e.details, index: i });
      throw e;
    }
  });
  const waits = steps.reduce((n, s) => n + (s.a === 'wait' ? s.ms : 0), 0);
  if (waits > LIMITS.batchWaitMs) throw new ComputerUseError('wait_too_long', `The waits in one batch add up to at most ${LIMITS.batchWaitMs} ms; this one has ${waits}.`, { max: LIMITS.batchWaitMs, total: waits });
  return steps;
}
