// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

/* A private Xvfb for one test file: its own display number, Unix socket only, optionally with a cookie. */

export interface Xvfb {
  readonly display: string;
  readonly number: number;
  /** The Xauthority file, when started with auth. */
  readonly xauthority?: string;
  stop(): Promise<void>;
}

/** Whether Xvfb can be started here (CI installs it; a dev box may not have it). */
export const hasXvfb = (): boolean => ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].some((p) => existsSync(p));

/** An Xauthority entry: family Local, the given display number, MIT-MAGIC-COOKIE-1. */
export function xauthEntry(number: number | '', cookie: Buffer, family = 256, address: string = hostname()): Buffer {
  const field = (b: Buffer): Buffer => Buffer.concat([Buffer.from([b.length >> 8, b.length & 0xff]), b]);
  return Buffer.concat([Buffer.from([family >> 8, family & 0xff]), field(Buffer.from(address)), field(Buffer.from(String(number))), field(Buffer.from('MIT-MAGIC-COOKIE-1')), field(cookie)]);
}

export async function startXvfb(opts: { auth?: boolean; size?: string } = {}): Promise<Xvfb> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const number = 300 + Math.floor(Math.random() * 600);
    if (existsSync(`/tmp/.X11-unix/X${number}`) || existsSync(`/tmp/.X${number}-lock`)) continue;
    const dir = mkdtempSync(join(tmpdir(), 'cu-xvfb-'));
    let xauthority: string | undefined;
    const args = [`:${number}`, '-screen', '0', opts.size ?? '1280x720x24', '-nolisten', 'tcp', '-noreset'];
    if (opts.auth === true) {
      xauthority = join(dir, 'Xauthority');
      writeFileSync(xauthority, xauthEntry(number, randomBytes(16)), { mode: 0o600 });
      args.push('-auth', xauthority);
    }
    const proc: ChildProcess = spawn('Xvfb', args, { stdio: 'ignore' });
    const ok = await new Promise<boolean>((resolve) => {
      const started = Date.now();
      const tick = setInterval(() => {
        if (existsSync(`/tmp/.X11-unix/X${number}`)) {
          clearInterval(tick);
          resolve(true);
        } else if (proc.exitCode !== null || Date.now() - started > 5000) {
          clearInterval(tick);
          resolve(false);
        }
      }, 25);
    });
    if (!ok) {
      proc.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
      continue;
    }
    return {
      display: `:${number}`,
      number,
      ...(xauthority !== undefined ? { xauthority } : {}),
      stop: () =>
        new Promise<void>((resolve) => {
          proc.once('exit', () => {
            rmSync(dir, { recursive: true, force: true });
            resolve();
          });
          proc.kill('SIGTERM');
        }),
    };
  }
  throw new Error('could not start Xvfb');
}
