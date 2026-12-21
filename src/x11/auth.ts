// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { readFile } from 'node:fs/promises';
import { isIPv4, isIPv6 } from 'node:net';
import { hostname as osHostname } from 'node:os';

/* The Xauthority file, read only from the path the caller gives (never from XAUTHORITY or HOME). Its cookie is
 * used for the handshake and then dropped: it is never logged, returned or put in an error. */

export interface XAuthEntry {
  readonly family: number;
  readonly address: Buffer;
  readonly number: string;
  readonly name: string;
  readonly data: Buffer;
}

export const FAMILY_LOCAL = 256;
export const FAMILY_WILD = 0xffff;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 4096;

/** Every entry of an Xauthority file (big-endian, length-prefixed fields). A truncated tail is ignored. */
export function parseXauthority(buf: Buffer): XAuthEntry[] {
  const out: XAuthEntry[] = [];
  let pos = 0;
  const field = (): Buffer | null => {
    if (pos + 2 > buf.length) return null;
    const n = buf.readUInt16BE(pos);
    pos += 2;
    if (pos + n > buf.length) return null;
    const b = buf.subarray(pos, pos + n);
    pos += n;
    return b;
  };
  while (pos + 2 <= buf.length && out.length < MAX_ENTRIES) {
    const family = buf.readUInt16BE(pos);
    pos += 2;
    const address = field();
    const number = field();
    const name = field();
    const data = field();
    if (address === null || number === null || name === null || data === null) break;
    out.push({ family, address: Buffer.from(address), number: number.toString('latin1'), name: name.toString('latin1'), data: Buffer.from(data) });
  }
  return out;
}

export const COOKIE_NAME = 'MIT-MAGIC-COOKIE-1';

/** Where we connect: the local machine (a Unix socket), or a TCP host. */
export type AuthTarget = { readonly local: true } | { readonly local: false; readonly host: string };

const FAMILY_INTERNET = 0;
const FAMILY_INTERNET6 = 6;

/**
 * The cookie for display number `display` (null: a socket path with no number given, so only a wildcard entry can
 * match). Entries are matched by address as well: a local connection takes Local entries for this host, a TCP one
 * takes Internet entries for that address; a wildcard-family entry matches either.
 */
export function findCookie(entries: readonly XAuthEntry[], display: number | null, target: AuthTarget = { local: true }, hostname: string = osHostname()): { name: string; data: Buffer } | null {
  const want = display === null ? null : String(display);
  const addressOk = (e: XAuthEntry): boolean => {
    if (e.family === FAMILY_WILD) return true;
    if (target.local) return e.family === FAMILY_LOCAL && e.address.toString('latin1') === hostname;
    if (e.family === FAMILY_INTERNET && isIPv4(target.host)) return e.address.equals(Buffer.from(target.host.split('.').map(Number)));
    if (e.family === FAMILY_INTERNET6 && isIPv6(target.host)) return true;
    return false;
  };
  const cookies = entries.filter((e) => e.name === COOKIE_NAME && addressOk(e));
  const exact = want === null ? undefined : cookies.find((e) => e.number === want);
  const any = cookies.find((e) => e.number === '');
  const hit = exact ?? any;
  return hit === undefined ? null : { name: hit.name, data: hit.data };
}

/** The cookie from the given file, or null when the file has none for this display. A missing file is null too. */
export async function readCookie(path: string, display: number | null, target: AuthTarget = { local: true }): Promise<{ name: string; data: Buffer } | null> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch {
    return null;
  }
  if (buf.length > MAX_FILE_BYTES) return null;
  return findCookie(parseXauthority(buf), display, target);
}
