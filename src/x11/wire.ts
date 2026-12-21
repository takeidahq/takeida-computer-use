// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { ComputerUseError } from '../errors.js';

/* The X server's bytes are untrusted input. Every read here is bounds-checked against the bytes
 * actually received, and every count is checked before anything is allocated from it. A short or lying message
 * becomes a protocol_error, never a RangeError, a huge allocation or a hang. */

export const pad4 = (n: number): number => (4 - (n % 4)) % 4;

export function protocolError(what: string, details: Record<string, unknown> = {}): ComputerUseError {
  return new ComputerUseError('protocol_error', `The X server sent a malformed reply (${what}); the connection was closed.`, details);
}

/** A bounds-checked view over one message. The byte order is the server's (we always ask for LSB first). */
export class Reader {
  readonly buf: Buffer;
  private readonly le: boolean;
  pos: number;

  constructor(buf: Buffer, littleEndian = true, pos = 0) {
    this.buf = buf;
    this.le = littleEndian;
    this.pos = pos;
  }

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  need(n: number, what: string): void {
    if (!Number.isInteger(n) || n < 0 || this.pos + n > this.buf.length) {
      throw protocolError(`${what}: needs ${n} bytes at ${this.pos}, has ${this.buf.length - this.pos}`);
    }
  }

  u8(what = 'u8'): number {
    this.need(1, what);
    return this.buf.readUInt8(this.pos++);
  }

  u16(what = 'u16'): number {
    this.need(2, what);
    const v = this.le ? this.buf.readUInt16LE(this.pos) : this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  i16(what = 'i16'): number {
    this.need(2, what);
    const v = this.le ? this.buf.readInt16LE(this.pos) : this.buf.readInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  u32(what = 'u32'): number {
    this.need(4, what);
    const v = this.le ? this.buf.readUInt32LE(this.pos) : this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  skip(n: number, what = 'skip'): void {
    this.need(n, what);
    this.pos += n;
  }

  /** `n` bytes, as a view (no copy). `n` comes from the message, so it's checked first. */
  bytes(n: number, what = 'bytes'): Buffer {
    this.need(n, what);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** `count` CARD32s, checked against the bytes present before the array is made. */
  u32s(count: number, what = 'u32s'): number[] {
    this.need(count * 4, what);
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) out[i] = this.u32(what);
    return out;
  }
}

/** Builds one request. Lengths are filled in by `done()`, in 4-byte units, with BIG-REQUESTS when needed. */
export class Writer {
  private parts: Buffer[] = [];
  private size = 0;

  u8(v: number): this {
    const b = Buffer.alloc(1);
    b.writeUInt8(v & 0xff);
    return this.push(b);
  }

  u16(v: number): this {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v & 0xffff);
    return this.push(b);
  }

  i16(v: number): this {
    const b = Buffer.alloc(2);
    b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.trunc(v))));
    return this.push(b);
  }

  u32(v: number): this {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v >>> 0);
    return this.push(b);
  }

  zero(n: number): this {
    return n > 0 ? this.push(Buffer.alloc(n)) : this;
  }

  bytes(b: Buffer): this {
    return this.push(b);
  }

  /** Bytes, then zeros to the next 4-byte boundary. */
  padded(b: Buffer): this {
    this.push(b);
    return this.zero(pad4(b.length));
  }

  private push(b: Buffer): this {
    this.parts.push(b);
    this.size += b.length;
    return this;
  }

  get length(): number {
    return this.size;
  }

  concat(): Buffer {
    return Buffer.concat(this.parts, this.size);
  }
}

/**
 * One request: the opcode, the data byte, and a body (everything after the 4-byte header), padded to 4.
 * A body too long for the 16-bit length uses the BIG-REQUESTS form when `bigRequests` is on; past `maxUnits`, it is
 * refused rather than sent.
 */
export function encodeRequest(opcode: number, data: number, body: Buffer, maxUnits: number, bigRequests: boolean): Buffer {
  const padded = body.length % 4 === 0 ? body : Buffer.concat([body, Buffer.alloc(pad4(body.length))]);
  const units = 1 + padded.length / 4;
  if (units <= 0xffff && units <= maxUnits) {
    const head = Buffer.alloc(4);
    head.writeUInt8(opcode, 0);
    head.writeUInt8(data & 0xff, 1);
    head.writeUInt16LE(units, 2);
    return Buffer.concat([head, padded]);
  }
  if (bigRequests && units + 1 <= maxUnits) {
    const head = Buffer.alloc(8);
    head.writeUInt8(opcode, 0);
    head.writeUInt8(data & 0xff, 1);
    head.writeUInt16LE(0, 2);
    head.writeUInt32LE(units + 1, 4);
    return Buffer.concat([head, padded]);
  }
  throw new ComputerUseError('invalid_action', `A request of ${units * 4} bytes is longer than the X server accepts.`, { units, maxUnits });
}
