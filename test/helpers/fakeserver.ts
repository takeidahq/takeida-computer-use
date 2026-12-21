// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* A fake X server on a Unix socket, for feeding the client exactly the bytes a test wants: a lying setup, an
 * oversized reply, an answer to nothing. It answers QueryExtension "not present" unless the test says otherwise. */

export interface FakeRequest {
  readonly opcode: number;
  readonly data: number;
  readonly seq: number;
  readonly body: Buffer;
}

export interface FakeServer {
  readonly path: string;
  readonly requests: FakeRequest[];
  /** The socket of the current client, to write raw bytes to. */
  client(): Socket;
  close(): Promise<void>;
}

/** A valid setup: one screen 1280×720, depth 24 at 32 bpp, one TrueColor visual. */
export function goodSetup(over: { nScreens?: number; nFormats?: number; extraLength?: number; minKeycode?: number } = {}): Buffer {
  const body: Buffer[] = [];
  const b = Buffer.alloc(32);
  b.writeUInt32LE(0, 0); // release
  b.writeUInt32LE(0x00200000, 4); // resource id base
  b.writeUInt32LE(0x001fffff, 8); // resource id mask
  b.writeUInt16LE(0, 16); // vendor length
  b.writeUInt16LE(65535, 18); // max request length
  b.writeUInt8(over.nScreens ?? 1, 20);
  b.writeUInt8(over.nFormats ?? 1, 21);
  b.writeUInt8(0, 22); // image byte order LSB
  b.writeUInt8(over.minKeycode ?? 8, 26);
  b.writeUInt8(255, 27);
  body.push(b);
  const fmt = Buffer.alloc(8);
  fmt.writeUInt8(24, 0);
  fmt.writeUInt8(32, 1);
  fmt.writeUInt8(32, 2);
  body.push(fmt);
  const screen = Buffer.alloc(40);
  screen.writeUInt32LE(0x100, 0); // root
  screen.writeUInt16LE(1280, 20);
  screen.writeUInt16LE(720, 22);
  screen.writeUInt32LE(0x21, 32); // root visual
  screen.writeUInt8(24, 38); // root depth
  screen.writeUInt8(1, 39); // depths
  body.push(screen);
  const depth = Buffer.alloc(8);
  depth.writeUInt8(24, 0);
  depth.writeUInt16LE(1, 2);
  body.push(depth);
  const visual = Buffer.alloc(24);
  visual.writeUInt32LE(0x21, 0);
  visual.writeUInt8(4, 4); // TrueColor
  visual.writeUInt32LE(0xff0000, 8);
  visual.writeUInt32LE(0x00ff00, 12);
  visual.writeUInt32LE(0x0000ff, 16);
  body.push(visual);
  const all = Buffer.concat(body);
  const head = Buffer.alloc(8);
  head.writeUInt8(1, 0);
  head.writeUInt16LE(11, 2);
  head.writeUInt16LE(over.extraLength ?? all.length / 4, 6);
  return Buffer.concat([head, all]);
}

/** A reply header for `seq`: 32 bytes, with `extraUnits` claimed after it. */
export function replyHead(seq: number, extraUnits = 0, dataByte = 0): Buffer {
  const r = Buffer.alloc(32);
  r.writeUInt8(1, 0);
  r.writeUInt8(dataByte, 1);
  r.writeUInt16LE(seq, 2);
  r.writeUInt32LE(extraUnits, 4);
  return r;
}

export async function startFakeServer(setup: Buffer, answer: (req: FakeRequest, sock: Socket) => Buffer | null = () => null): Promise<FakeServer> {
  const dir = mkdtempSync(join(tmpdir(), 'cu-fake-'));
  const path = join(dir, 'X');
  const requests: FakeRequest[] = [];
  let current: Socket | null = null;
  const server: Server = createServer((sock) => {
    current = sock;
    let buf = Buffer.alloc(0);
    let greeted = false;
    let seq = 0;
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!greeted) {
        if (buf.length < 12) return;
        const n = buf.readUInt16LE(6);
        const dl = buf.readUInt16LE(8);
        const need = 12 + n + ((4 - (n % 4)) % 4) + dl + ((4 - (dl % 4)) % 4);
        if (buf.length < need) return;
        buf = buf.subarray(need);
        greeted = true;
        sock.write(setup);
      }
      while (buf.length >= 4) {
        const units = buf.readUInt16LE(2);
        if (buf.length < units * 4) return;
        const req: FakeRequest = { opcode: buf.readUInt8(0), data: buf.readUInt8(1), seq: ++seq & 0xffff, body: buf.subarray(4, units * 4) };
        buf = buf.subarray(units * 4);
        requests.push(req);
        if (req.opcode === 98) {
          // QueryExtension: not present.
          sock.write(replyHead(req.seq));
          continue;
        }
        const out = answer(req, sock);
        if (out !== null) sock.write(out);
      }
    });
    sock.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(path, r));
  return {
    path,
    requests,
    client: () => current!,
    close: () =>
      new Promise<void>((r) => {
        current?.destroy();
        server.close(() => {
          rmSync(dir, { recursive: true, force: true });
          r();
        });
      }),
  };
}
