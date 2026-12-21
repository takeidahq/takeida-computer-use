import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VERSION } from '../src/index.js';

describe('skeleton', () => {
  it('exports the package version', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  // CI runs the suite under xvfb-run; the SDK's tests will need a real X server, so prove one is there.
  it.runIf(process.env['CI'] !== undefined)('has an X server to talk to', () => {
    const display = process.env['DISPLAY'];
    expect(display).toMatch(/^:\d+/);
    const out = execFileSync('xdpyinfo', ['-display', display as string], { encoding: 'utf8' });
    expect(out).toContain('dimensions:');
  });
});
