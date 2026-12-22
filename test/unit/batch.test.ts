// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from 'vitest';

import type { Backend, WindowBackend, WindowInfo } from '../../src/backend.js';
import { ComputerUseError } from '../../src/errors.js';
import { ComputerUse, type Policy } from '../../src/index.js';

/* The batch engine against a recording backend: per-step policy, stop and abort, release on failure, one
 * call at a time per window, and the whole batch checked before any of it runs. */

const WIN: WindowInfo = { id: '0x10', pid: 1, className: 'App', instance: 'app', title: 't', x: 0, y: 0, width: 100, height: 100, viewable: true };

function recorder(fail?: (call: string) => ComputerUseError | null) {
  const calls: string[] = [];
  let released = 0;
  const rec = async (c: string): Promise<void> => {
    calls.push(c);
    const e = fail?.(c) ?? null;
    if (e !== null) throw e;
    await new Promise((r) => setTimeout(r, 1));
  };
  const wb: WindowBackend = {
    info: async () => WIN,
    move: (x, y) => rec(`move ${x},${y}`),
    button: (b, d) => rec(`${b} ${d ? 'down' : 'up'}`),
    scrollNotch: (dx, dy) => rec(`scroll ${dx},${dy}`),
    key: (s, d) => rec(`key ${s.toString(16)} ${d ? 'down' : 'up'}`).then(() => false),
    type: (t) => rec(`type ${t.length}`).then(() => 0),
    settle: async () => undefined,
    focus: () => rec('focus'),
    capture: async () => ({ width: 2, height: 1, rgb: Buffer.from([1, 2, 3, 4, 5, 6]) }),
    releaseAll: async () => void released++,
    flush: async () => undefined,
    onGone: () => () => undefined,
    detach: async () => undefined,
  };
  const backend: Backend = { listWindows: async () => [WIN], watchWindows: async () => () => undefined, attach: async () => wb, close: async () => undefined };
  return { backend, calls, released: () => released };
}

describe('batch', () => {
  it('runs every step in order, focusing (and checking) before each input step, with one result (v0.2.1)', async () => {
    const r = recorder();
    const h = await ComputerUse.withBackend(r.backend, { pointerSettleMs: 0 }).attach('0x10');
    const res = await h.batch([{ a: 'click', button: 'left', count: 2, x: 0.5, y: 0.5 }, { a: 'chord', keys: ['Ctrl', 's'] }, { a: 'capture' }]);
    expect(res.ok).toBe(true);
    expect(r.calls).toEqual(['focus', 'move 0.5,0.5', 'left down', 'left up', 'left down', 'left up', 'focus', 'key ffe3 down', 'key 73 down', 'key 73 up', 'key ffe3 up']);
    expect(res.steps[2]!.capture).toMatchObject({ width: 2, height: 1, scale: 1 });
  });

  it('asks the policy at each step: a gate that closes mid-batch stops the rest, and its words come through', async () => {
    const r = recorder();
    let n = 0;
    const policy: Policy = { check: () => (++n >= 2 ? { allow: false, code: 'held', message: 'Session B holds this window (sharing it on a call). Wait and try again, or message that session.', details: { holder: 'B', how: 'sharing' } } : { allow: true }) };
    const h = await ComputerUse.withBackend(r.backend, { policy }).attach('0x10');
    const res = await h.batch([{ a: 'move', x: 0, y: 0 }, { a: 'type', text: 'hi' }, { a: 'key', key: 'Enter' }]);
    expect(res.steps.map((s) => s.status)).toEqual(['ok', 'error', 'skipped']);
    expect(res.steps[1]!.error).toEqual({ code: 'policy_denied', message: 'Session B holds this window (sharing it on a call). Wait and try again, or message that session.', details: { policyCode: 'held', holder: 'B', how: 'sharing' } });
    expect(r.calls.some((c) => c.startsWith('type'))).toBe(false);
  });

  it('captures ask the policy too, as "see"', async () => {
    const r = recorder();
    const kinds: string[] = [];
    const h = await ComputerUse.withBackend(r.backend, { policy: { check: (q) => (kinds.push(q.kind), { allow: true }) } }).attach('0x10');
    await h.batch([{ a: 'capture' }, { a: 'move', x: 0, y: 0 }]);
    expect(kinds).toEqual(['see', 'act']);
  });

  it('a failed step releases everything held; stopOnError false runs the rest', async () => {
    const r = recorder((c) => (c === 'left up' ? new ComputerUseError('window_gone', 'gone') : null));
    const h = await ComputerUse.withBackend(r.backend).attach('0x10');
    const res = await h.batch([{ a: 'down', button: 'left' }, { a: 'up', button: 'left' }, { a: 'move', x: 1, y: 1 }], { stopOnError: false });
    expect(res.steps.map((s) => s.status)).toEqual(['ok', 'error', 'ok']);
    expect(r.released()).toBe(1);
  });

  it('abort: the current wait stops, the rest are aborted, input released', async () => {
    const r = recorder();
    const h = await ComputerUse.withBackend(r.backend).attach('0x10');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const res = await h.batch([{ a: 'down', button: 'left' }, { a: 'wait', ms: 5000 }, { a: 'up', button: 'left' }], { signal: ac.signal });
    expect(res.steps.map((s) => s.status)).toEqual(['ok', 'aborted', 'aborted']);
    expect(r.released()).toBeGreaterThanOrEqual(1);
    expect(res.ms).toBeLessThan(2000);
  });

  it('an over-long batch is refused before anything runs', async () => {
    const r = recorder();
    const h = await ComputerUse.withBackend(r.backend).attach('0x10');
    // Async: a refused batch rejects the promise, it doesn't throw (Gabe, finding 3).
    const p = h.batch(new Array(51).fill({ a: 'move', x: 0, y: 0 }));
    expect(p).toBeInstanceOf(Promise);
    await expect(p).rejects.toMatchObject({ code: 'batch_too_long' });
    expect(r.calls).toEqual([]);
  });

  it('two calls on one window never interleave', async () => {
    const r = recorder();
    const h = await ComputerUse.withBackend(r.backend).attach('0x10');
    await Promise.all([h.batch([{ a: 'type', text: 'aaa' }, { a: 'key', key: 'a' }]), h.batch([{ a: 'type', text: 'bb' }, { a: 'key', key: 'b' }])]);
    const typed = r.calls.filter((c) => c.startsWith('type') || c.startsWith('key'));
    expect(typed).toEqual(['type 3', 'key 61 down', 'key 61 up', 'type 2', 'key 62 down', 'key 62 up']);
  });

  it('act throws the step error; a detached handle is closed', async () => {
    const r = recorder((c) => (c === 'focus' ? new ComputerUseError('window_not_viewable', 'hidden') : null));
    const h = await ComputerUse.withBackend(r.backend).attach('0x10');
    await expect(h.act({ a: 'key', key: 'a' })).rejects.toMatchObject({ code: 'window_not_viewable' });
    await h.detach();
    await expect(h.batch([{ a: 'wait', ms: 0 }])).rejects.toMatchObject({ code: 'closed' });
  });

  it("a policy that throws is a typed error, never a raw throw", async () => {
    const r = recorder();
    const h = await ComputerUse.withBackend(r.backend, { policy: { check: () => { throw new Error('bug'); } } }).attach('0x10');
    const res = await h.batch([{ a: 'move', x: 0, y: 0 }]);
    expect(res.steps[0]!.error!.code).toBe('protocol_error');
  });
});
