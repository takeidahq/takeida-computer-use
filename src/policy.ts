// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import type { Action } from './actions.js';
import type { WindowInfo } from './backend.js';

/* Pluggable policy. Every action and every capture asks the policy first, and a deny means none of that
 * step reaches the window. The SDK knows nothing of calls, sessions or people: a caller's gate is a policy, and
 * its words reach the caller unchanged as a policy_denied error. */

export type PolicyRequest =
  | { readonly kind: 'act'; readonly window: WindowInfo; readonly action: Action }
  | { readonly kind: 'see'; readonly window: WindowInfo };

export type PolicyDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly code: string; readonly message: string; readonly details?: Readonly<Record<string, unknown>> };

export interface Policy {
  check(req: PolicyRequest): PolicyDecision | Promise<PolicyDecision>;
}

export const ALLOW: PolicyDecision = Object.freeze({ allow: true });

export const allowAll: Policy = { check: () => ALLOW };

export interface AllowlistOptions {
  /** WM_CLASS class or instance names. */
  readonly classes?: readonly string[];
  readonly pids?: readonly number[];
  /** Exact titles. Titles come from apps, so prefer classes or pids. */
  readonly titles?: readonly string[];
}

/** Only windows that match one of the lists may be driven or seen. */
export function allowlist(opts: AllowlistOptions): Policy {
  const classes = new Set(opts.classes ?? []);
  const pids = new Set(opts.pids ?? []);
  const titles = new Set(opts.titles ?? []);
  return {
    check({ window: w }) {
      const ok =
        (w.className !== null && classes.has(w.className)) ||
        (w.instance !== null && classes.has(w.instance)) ||
        (w.pid !== null && pids.has(w.pid)) ||
        (w.title !== null && titles.has(w.title));
      return ok ? ALLOW : { allow: false, code: 'not_allowlisted', message: "This window isn't on the list of apps that may be used." };
    },
  };
}

export interface RateLimitOptions {
  readonly actionsPerSecond?: number;
  /** Characters typed per second (a `type` counts its characters, a `key` one). */
  readonly charsPerSecond?: number;
  /** For tests. */
  readonly now?: () => number;
}

/** A sliding one-second window over actions and typed characters. Captures aren't counted. */
export function rateLimit(opts: RateLimitOptions): Policy {
  const now = opts.now ?? Date.now;
  const actions: number[] = [];
  const chars: { at: number; n: number }[] = [];
  return {
    check(req) {
      if (req.kind !== 'act') return ALLOW;
      const t = now();
      while (actions.length > 0 && t - actions[0]! >= 1000) actions.shift();
      while (chars.length > 0 && t - chars[0]!.at >= 1000) chars.shift();
      const a = req.action;
      const n = a.a === 'type' ? [...a.text].length : a.a === 'key' ? 1 : 0;
      if (opts.actionsPerSecond !== undefined && actions.length >= opts.actionsPerSecond) {
        return { allow: false, code: 'rate_limited', message: `At most ${opts.actionsPerSecond} actions a second. Wait a moment and try again.` };
      }
      const typed = chars.reduce((s, c) => s + c.n, 0);
      if (opts.charsPerSecond !== undefined && n > 0 && typed + n > opts.charsPerSecond) {
        return { allow: false, code: 'rate_limited', message: `At most ${opts.charsPerSecond} characters a second. Wait a moment and try again.` };
      }
      actions.push(t);
      if (n > 0) chars.push({ at: t, n });
      return ALLOW;
    },
  };
}

/** Every policy in order; the first deny wins. */
export function combine(...policies: Policy[]): Policy {
  return {
    async check(req) {
      for (const p of policies) {
        const d = await p.check(req);
        if (!d.allow) return d;
      }
      return ALLOW;
    },
  };
}
