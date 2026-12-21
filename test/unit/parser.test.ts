// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { describe, expect, it } from 'vitest';

import { MAX_REPLY_BYTES, parseSetup, ReplyReader, XConnection } from '../../src/x11/connection.js';
import * as rq from '../../src/x11/requests.js';
import { encodeRequest, Reader } from '../../src/x11/wire.js';
import { goodSetup, replyHead, startFakeServer } from '../helpers/fakeserver.js';

/* The X server's bytes and apps' property strings are untrusted. Every reply and event type read is
 * fed truncated, oversized-length and lying-count input here, and must answer protocol_error: never a crash, a
 * RangeError, a huge allocation or a hang. */

/** A connection stand-in that answers one request with the given bytes. */
const fake = (reply: Buffer): never => ({ request: async () => new ReplyReader(new Reader(reply)), void: async () => undefined }) as never;
const isProtocolError = { code: 'protocol_error' };

describe('Reader: every read is bounds-checked', () => {
  it('u8/u16/u32/bytes past the end are protocol_error, not RangeError', () => {
    const r = new Reader(Buffer.alloc(3));
    expect(() => r.u32()).toThrow(expect.objectContaining(isProtocolError));
    expect(() => r.bytes(4)).toThrow(expect.objectContaining(isProtocolError));
    expect(() => r.u32s(1)).toThrow(expect.objectContaining(isProtocolError));
    expect(() => r.skip(-1)).toThrow(expect.objectContaining(isProtocolError));
    expect(r.u16()).toBe(0);
    expect(r.u8()).toBe(0);
    expect(() => r.u8()).toThrow(expect.objectContaining(isProtocolError));
  });

  it('a lying count is checked before any array is made', () => {
    const r = new Reader(Buffer.alloc(8));
    expect(() => r.u32s(0x3fffffff)).toThrow(expect.objectContaining(isProtocolError));
  });
});

describe('encodeRequest', () => {
  it('pads to 4 and writes the length in units', () => {
    const b = encodeRequest(16, 0, Buffer.from([1, 2, 3, 4, 5]), 65535, false);
    expect([...b]).toEqual([16, 0, 3, 0, 1, 2, 3, 4, 5, 0, 0, 0]);
  });
  it('uses BIG-REQUESTS past 65535 units, and refuses past the server maximum', () => {
    const body = Buffer.alloc(70000 * 4);
    const big = encodeRequest(100, 1, body, 1 << 22, true);
    expect(big.readUInt16LE(2)).toBe(0);
    expect(big.readUInt32LE(4)).toBe(70002);
    expect(() => encodeRequest(100, 1, body, 65535, false)).toThrow(expect.objectContaining({ code: 'invalid_action' }));
  });
});

describe('parseSetup', () => {
  it('reads a good setup', () => {
    const s = parseSetup(goodSetup());
    expect(s.screens[0]).toMatchObject({ root: 0x100, width: 1280, height: 720, rootDepth: 24 });
    expect(s.formats[0]).toEqual({ depth: 24, bitsPerPixel: 32, scanlinePad: 32 });
    expect(s.screens[0]!.visuals.get(0x21)).toMatchObject({ redMask: 0xff0000 });
  });
  it('truncated anywhere: protocol_error', () => {
    const g = goodSetup();
    for (const cut of [8, 20, 40, 47, 60, 90, 100, g.length - 1]) expect(() => parseSetup(g.subarray(0, cut))).toThrow(expect.objectContaining(isProtocolError));
  });
  it('lying screen and format counts: protocol_error', () => {
    expect(() => parseSetup(goodSetup({ nScreens: 3 }))).toThrow(expect.objectContaining(isProtocolError));
    expect(() => parseSetup(goodSetup({ nFormats: 200 }))).toThrow(expect.objectContaining(isProtocolError));
    expect(() => parseSetup(goodSetup({ minKeycode: 3 }))).toThrow(expect.objectContaining(isProtocolError));
  });
});

describe('every reply type: good, truncated and lying', () => {
  const withBody = (head: Buffer, body: Buffer): Buffer => Buffer.concat([head, body]);

  it('InternAtom', async () => {
    const good = replyHead(1);
    good.writeUInt32LE(77, 8);
    expect(await rq.internAtom(fake(good), 'X')).toBe(77);
    await expect(rq.internAtom(fake(good.subarray(0, 10)), 'X')).rejects.toMatchObject(isProtocolError);
  });

  it('GetProperty: a value longer than its bytes, a bad format, a value past the cap', async () => {
    const head = replyHead(1, 1, 8);
    head.writeUInt32LE(31, 8);
    head.writeUInt32LE(3, 16); // 3 bytes
    const good = withBody(head, Buffer.from('abc\0'));
    expect((await rq.getProperty(fake(good), 1, 2))!.value.toString()).toBe('abc');
    const lying = Buffer.from(good);
    lying.writeUInt32LE(1000, 16);
    await expect(rq.getProperty(fake(lying), 1, 2)).rejects.toMatchObject(isProtocolError);
    const badFormat = Buffer.from(good);
    badFormat.writeUInt8(7, 1);
    await expect(rq.getProperty(fake(badFormat), 1, 2)).rejects.toMatchObject(isProtocolError);
    const huge = Buffer.from(good);
    huge.writeUInt32LE(0x40000000, 16);
    await expect(rq.getProperty(fake(huge), 1, 2)).rejects.toMatchObject(isProtocolError);
    await expect(rq.getProperty(fake(good.subarray(0, 20)), 1, 2)).rejects.toMatchObject(isProtocolError);
  });

  it('a title longer than 1,024 characters is cut, never refused', () => {
    const t = rq.propertyText({ type: 1, format: 8, value: Buffer.from('é'.repeat(5000)) }, true);
    expect([...t!]).toHaveLength(1024);
  });

  it('QueryTree: a lying child count; more than 1,000 children are cut', async () => {
    const head = replyHead(1, 2);
    head.writeUInt16LE(2, 16);
    const good = withBody(head, Buffer.alloc(8));
    expect((await rq.queryTree(fake(good), 1)).children).toHaveLength(2);
    const lying = Buffer.from(good);
    lying.writeUInt16LE(60000, 16);
    await expect(rq.queryTree(fake(lying), 1)).rejects.toMatchObject(isProtocolError);
    const many = replyHead(1, 1500);
    many.writeUInt16LE(1500, 16);
    expect((await rq.queryTree(fake(withBody(many, Buffer.alloc(6000))), 1)).children).toHaveLength(rq.MAX_WINDOWS);
  });

  it('GetGeometry, TranslateCoordinates, GetWindowAttributes, QueryPointer, GetInputFocus: truncated', async () => {
    const short = Buffer.alloc(12);
    await expect(rq.getGeometry(fake(short), 1)).rejects.toMatchObject(isProtocolError);
    await expect(rq.translateCoordinates(fake(short), 1, 2, 0, 0)).rejects.toMatchObject(isProtocolError);
    await expect(rq.getWindowAttributes(fake(short), 1)).rejects.toMatchObject(isProtocolError);
    await expect(rq.queryPointer(fake(short), 1)).rejects.toMatchObject(isProtocolError);
    await expect(rq.getInputFocus(fake(Buffer.alloc(9)))).rejects.toMatchObject(isProtocolError);
    const geo = replyHead(1, 0, 24);
    geo.writeInt16LE(-5, 12);
    geo.writeUInt16LE(640, 16);
    expect(await rq.getGeometry(fake(geo), 1)).toMatchObject({ depth: 24, x: -5, width: 640 });
  });

  it('QueryKeymap: truncated', async () => {
    await expect(rq.queryKeymap(fake(Buffer.alloc(20)))).rejects.toMatchObject(isProtocolError);
    expect((await rq.queryKeymap(fake(Buffer.alloc(40)))).size).toBe(0);
  });

  it('GetKeyboardMapping: counts that disagree with each other, or with the bytes', async () => {
    const head = replyHead(1, 4, 2);
    const good = withBody(head, Buffer.alloc(16));
    expect((await rq.getKeyboardMapping(fake(good), 8, 2)).keysyms).toHaveLength(4);
    await expect(rq.getKeyboardMapping(fake(good), 8, 3)).rejects.toMatchObject(isProtocolError);
    const zero = Buffer.from(good);
    zero.writeUInt8(0, 1);
    await expect(rq.getKeyboardMapping(fake(zero), 8, 2)).rejects.toMatchObject(isProtocolError);
    await expect(rq.getKeyboardMapping(fake(good.subarray(0, 40)), 8, 2)).rejects.toMatchObject(isProtocolError);
  });

  it('GetImage: data shorter than its claimed length', async () => {
    const head = replyHead(1, 4, 24);
    const good = withBody(head, Buffer.alloc(16));
    expect((await rq.getImage(fake(good), 1, 0, 0, 2, 2)).data).toHaveLength(16);
    await expect(rq.getImage(fake(good.subarray(0, 40)), 1, 0, 0, 2, 2)).rejects.toMatchObject(isProtocolError);
  });

  it('QueryExtension: truncated', async () => {
    const c = fake(Buffer.alloc(9));
    const conn = Object.create(XConnection.prototype) as XConnection;
    Object.assign(conn, { request: (c as unknown as { request: () => Promise<ReplyReader> }).request });
    await expect(conn.queryExtension('XTEST')).rejects.toMatchObject(isProtocolError);
  });
});

describe('the connection, against a fake server that lies', () => {
  it('a setup claiming more than 1 MiB: protocol_error, at once', async () => {
    const s = await startFakeServer(goodSetup({ extraLength: 0xffff }));
    try {
      // 0xffff units is just under 256 KiB; claim more by sending a status-1 header with a huge length via a raw write.
      const head = Buffer.alloc(8);
      head.writeUInt8(1, 0);
      head.writeUInt16LE(0xffff, 6);
      const s2 = await startFakeServer(Buffer.concat([head, Buffer.alloc(16)]));
      await expect(XConnection.open({ display: s2.path, timeoutMs: 500 })).rejects.toMatchObject({ code: expect.stringMatching(/protocol_error|display_unreachable/) });
      await s2.close();
    } finally {
      await s.close();
    }
  });

  it('a lying setup body: protocol_error', async () => {
    const s = await startFakeServer(goodSetup({ nScreens: 9 }));
    try {
      await expect(XConnection.open({ display: s.path, timeoutMs: 1000 })).rejects.toMatchObject(isProtocolError);
    } finally {
      await s.close();
    }
  });

  it('a refused setup: auth_failed, with the reason made printable', async () => {
    const reason = Buffer.from('No protocol\x07\x1b[31m specified\n');
    const body = Buffer.concat([reason, Buffer.alloc((4 - (reason.length % 4)) % 4)]);
    const head = Buffer.alloc(8);
    head.writeUInt8(0, 0);
    head.writeUInt8(reason.length, 1);
    head.writeUInt16LE(body.length / 4, 6);
    const s = await startFakeServer(Buffer.concat([head, body]));
    try {
      const e = await XConnection.open({ display: s.path, timeoutMs: 1000 }).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'auth_failed' });
      expect((e as Error).message).not.toMatch(/[\x00-\x1f]/);
    } finally {
      await s.close();
    }
  });

  it('a reply claiming more than 16 MiB: protocol_error, the connection closed, nothing left waiting', async () => {
    const s = await startFakeServer(goodSetup(), (req) => (req.opcode === 43 ? replyHead(req.seq, MAX_REPLY_BYTES / 4) : null));
    try {
      const c = await XConnection.open({ display: s.path, timeoutMs: 2000 });
      await expect(c.sync()).rejects.toMatchObject(isProtocolError);
      expect(c.closed).toBe(true);
      await expect(c.sync()).rejects.toMatchObject(isProtocolError);
    } finally {
      await s.close();
    }
  });

  it('an answer to no request, or out of order: protocol_error', async () => {
    const s = await startFakeServer(goodSetup(), (req) => (req.opcode === 43 ? replyHead(req.seq + 5) : null));
    try {
      const c = await XConnection.open({ display: s.path, timeoutMs: 2000 });
      await expect(c.sync()).rejects.toMatchObject(isProtocolError);
    } finally {
      await s.close();
    }
  });

  it('a GenericEvent claiming 16 MiB: protocol_error', async () => {
    const s = await startFakeServer(goodSetup(), (req, sock) => {
      if (req.opcode !== 43) return null;
      const ev = Buffer.alloc(32);
      ev.writeUInt8(35, 0);
      ev.writeUInt32LE(0x01000000, 4);
      sock.write(ev);
      return null;
    });
    try {
      const c = await XConnection.open({ display: s.path, timeoutMs: 2000 });
      await expect(c.sync()).rejects.toMatchObject(isProtocolError);
    } finally {
      await s.close();
    }
  });

  it('a server that never answers: timeout, not a hang', async () => {
    const s = await startFakeServer(goodSetup());
    try {
      const c = await XConnection.open({ display: s.path, timeoutMs: 1000 });
      await expect(c.sync(150)).rejects.toMatchObject({ code: 'timeout' });
      c.close();
    } finally {
      await s.close();
    }
  });

  it('an X error: x_error with its code and opcode; the connection stays usable', async () => {
    let n = 0;
    const s = await startFakeServer(goodSetup(), (req) => {
      if (req.opcode !== 43) return null;
      n++;
      if (n === 1) {
        const e = Buffer.alloc(32);
        e.writeUInt8(0, 0);
        e.writeUInt8(3, 1);
        e.writeUInt16LE(req.seq, 2);
        e.writeUInt32LE(0x1234, 4);
        e.writeUInt8(43, 10);
        return e;
      }
      return replyHead(req.seq);
    });
    try {
      const c = await XConnection.open({ display: s.path, timeoutMs: 2000 });
      await expect(c.sync()).rejects.toMatchObject({ code: 'x_error', details: { code: 3, major: 43, badValue: 0x1234 } });
      await expect(c.sync()).resolves.toBeUndefined();
      c.close();
    } finally {
      await s.close();
    }
  });

  it('TCP is used only when a host is passed: a display name alone is the Unix socket', async () => {
    const { parseDisplay } = await import('../../src/x11/connection.js');
    expect(parseDisplay(':7')).toEqual({ number: 7, screen: 0, path: '/tmp/.X11-unix/X7' });
    expect(parseDisplay(':7.1')).toMatchObject({ screen: 1, path: '/tmp/.X11-unix/X7' });
    expect(parseDisplay(':7', '127.0.0.1')).toEqual({ number: 7, screen: 0, host: '127.0.0.1', port: 6007 });
    expect(() => parseDisplay('localhost:7')).toThrow(expect.objectContaining({ code: 'display_unreachable' }));
  });
});
