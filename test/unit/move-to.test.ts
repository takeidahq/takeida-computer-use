// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from 'vitest';

import { ComputerUse, type Backend, type WindowBackend, type WindowInfo } from '../../src/index.js';

/* moveTo (v0.2.2): a person's pointer streamed over a window. Plain motion: no raise, no focus, no hold; asked of the
 * policy; never queued behind typing; never between a press's aim and the press. */

const WIN: WindowInfo = { id: '0x10', pid: 1, className: 'c', instance: 'c', title: 't', x: 0, y: 0, width: 100, height: 100, viewable: true };

function backend(slowTypeMs = 0) {
  const calls: string[] = [];
  const wb: WindowBackend = {
    info: async () => WIN,
    move: async (x, y) => void calls.push(`move ${x},${y}`),
    button: async (b, d) => void calls.push(`${b} ${d ? 'down' : 'up'}`),
    scrollNotch: async () => undefined,
    key: async () => false,
    type: async (t) => {
      calls.push(`type start ${t}`);
      await new Promise((r) => setTimeout(r, slowTypeMs));
      calls.push(`type end ${t}`);
      return 0;
    },
    settle: async () => undefined,
    focus: async () => void calls.push('focus'),
    capture: async () => ({ width: 1, height: 1, rgb: Buffer.alloc(3) }),
    releaseAll: async () => undefined,
    flush: async () => undefined,
    onGone: () => () => undefined,
    detach: async () => undefined,
  };
  const b: Backend = { listWindows: async () => [WIN], watchWindows: async () => () => undefined, attach: async () => wb, close: async () => undefined };
  return { b, calls };
}

describe('moveTo (v0.2.2)', () => {
  it('moves the pointer and nothing else: no focus, no raise, no hold', async () => {
    const t = backend();
    const h = await ComputerUse.withBackend(t.b, { pointerSettleMs: 0 }).attach('0x10');
    await h.moveTo(0.25, 0.75);
    expect(t.calls).toEqual(['move 0.25,0.75']);
  });

  it('is asked of the policy: refused, nothing moves', async () => {
    const t = backend();
    const h = await ComputerUse.withBackend(t.b, { policy: { check: () => ({ allow: false, code: 'not_armed', message: 'Nobody has control.' }) } }).attach('0x10');
    await expect(h.moveTo(0.5, 0.5)).rejects.toMatchObject({ code: 'policy_denied' });
    expect(t.calls).toEqual([]);
  });

  it('a point outside 0..1 is refused, nothing sent', async () => {
    const t = backend();
    const h = await ComputerUse.withBackend(t.b).attach('0x10');
    await expect(h.moveTo(1.5, 0.5)).rejects.toMatchObject({ code: 'coord_outside' });
    expect(t.calls).toEqual([]);
  });

  it('is never queued behind typing: it moves while a long text is still being typed', async () => {
    const t = backend(200);
    const h = await ComputerUse.withBackend(t.b).attach('0x10');
    const typing = h.batch([{ a: 'type', text: 'long text' }]);
    await new Promise((r) => setTimeout(r, 20));
    await h.moveTo(0.5, 0.5);
    expect(t.calls).toContain('move 0.5,0.5');
    expect(t.calls).not.toContain('type end long text');
    await typing;
  });

  it("never between a click's aim and its press: a moveTo during the click's settle moves only after the press (Geen on #12)", async () => {
    const t = backend();
    const h = await ComputerUse.withBackend(t.b, { pointerSettleMs: 50 }).attach('0x10');
    const click = h.batch([{ a: 'click', button: 'left', count: 1, x: 0.1, y: 0.1 }]);
    await new Promise((r) => setTimeout(r, 15)); // the click has aimed and is settling
    const moving = h.moveTo(0.9, 0.9);
    await Promise.all([click, moving]);
    const iPress = t.calls.indexOf('left down');
    const iMove = t.calls.indexOf('move 0.9,0.9');
    expect(iPress).toBeGreaterThan(-1);
    expect(iMove).toBeGreaterThan(t.calls.indexOf('left up'));
  });

  it('a click that starts while a moveTo is being asked of the policy is waited for too: the move goes after its press (Geen on #12)', async () => {
    const t = backend();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const h = await ComputerUse.withBackend(t.b, {
      pointerSettleMs: 30,
      policy: {
        check: async (q) => {
          // Only the moveTo's check is slow.
          if (q.kind === 'act' && (q.action as { a: string }).a === 'move' && first) {
            first = false;
            await gate;
          }
          return { allow: true };
        },
      },
    }).attach('0x10');
    const moving = h.moveTo(0.9, 0.9);
    await new Promise((r) => setTimeout(r, 5));
    const click = h.batch([{ a: 'click', button: 'left', count: 1, x: 0.1, y: 0.1 }]);
    await new Promise((r) => setTimeout(r, 10)); // the click has begun (aim and settle)
    release();
    await Promise.all([click, moving]);
    expect(t.calls.indexOf('move 0.9,0.9')).toBeGreaterThan(t.calls.indexOf('left up'));
  });
});

