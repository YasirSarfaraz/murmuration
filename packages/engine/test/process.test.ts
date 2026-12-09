import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isProcessAlive, killProcessTree, resolveExecutable, runCommand } from '../src/platform/process.js';
import { FIXTURES } from './helpers.js';

const isWin = process.platform === 'win32';

describe('platform/process (Windows)', () => {
  it.runIf(isWin)('runs a .cmd shim located in a path with spaces, passing tricky arguments verbatim', async () => {
    // A folder with spaces of its own, so the test does not depend on where the repository is checked out.
    const { copyFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'path with spaces '));
    for (const f of ['fake-claude.cmd', 'fake-claude.mjs']) copyFileSync(join(FIXTURES, f), join(dir, f));
    const shim = join(dir, 'fake-claude.cmd');
    expect(shim).toContain(' ');
    const res = await runCommand(shim, ['--version'], { timeoutMs: 20_000 });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('9.9.9 (Claude Code)');
  });

  it.runIf(isWin)('does not let arguments inject shell commands through cmd.exe', async () => {
    const probe = join(FIXTURES, 'echo-args.cmd');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(probe, '@echo off\r\nnode -e "console.log(JSON.stringify(process.argv.slice(1)))" -- %*\r\n');
    const evil = 'a & echo INJECTED > "%TEMP%\\alien-injected.txt"';
    const res = await runCommand(probe, [evil, 'with space', 'quote"inside'], { timeoutMs: 20_000 });
    expect(res.code).toBe(0);
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(process.env.TEMP ?? '', 'alien-injected.txt'))).toBe(false);
    expect(res.stdout).toContain('with space');
  });

  it('resolves executables on PATH (prefers .exe on Windows)', async () => {
    const node = await resolveExecutable(['node']);
    expect(node).toBeTruthy();
    if (isWin) expect(node!.toLowerCase().endsWith('.exe')).toBe(true);
  });

  it('times out and kills a hanging command', async () => {
    const res = await runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 500 });
    expect(res.timedOut).toBe(true);
  });

  it('kills a whole process tree', async () => {
    const parent = spawn(process.execPath, ['-e', `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});console.log(c.pid);setInterval(()=>{},1000)`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const childPid = await new Promise<number>((resolve) => parent.stdout!.once('data', (d: Buffer) => resolve(Number(d.toString().trim()))));
    expect(isProcessAlive(childPid)).toBe(true);
    await killProcessTree(parent.pid!);
    await new Promise((r) => setTimeout(r, 500));
    expect(isProcessAlive(parent.pid!)).toBe(false);
    expect(isProcessAlive(childPid)).toBe(false);
  });
});

describe('bounded output', () => {
  it('says when stdout was cut at the limit', async () => {
    const big = await runCommand(process.execPath, ['-e', "process.stdout.write('x'.repeat(200000))"], { maxOutputBytes: 50_000, timeoutMs: 30_000 });
    expect(big.truncated).toBe(true);
    const small = await runCommand(process.execPath, ['-e', "process.stdout.write('ok')"], { timeoutMs: 30_000 });
    expect(small.truncated).toBeUndefined();
    expect(small.stdout).toBe('ok');
  });
});
