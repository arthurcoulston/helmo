import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { launchGroupFile, recordLaunchDispatch, recordLaunchIntent, settleLaunch } from '../src/launch-journal.js';
import { interruptReceipt, ownInterrupt, requestInterrupt, waitInterrupt } from '../src/worker-interrupt.js';
import { runSession, spawnSession } from '../src/shim.js';
import type { GlobalConfig, LoopConfig } from '../src/types.js';
import { sGet, sSet } from '../src/sentinels.js';
import { teamResume } from '../src/team-control.js';

function target(worker = 'builder', launch = 'test-launch') {
  recordLaunchIntent(worker, launch);
  recordLaunchDispatch(worker, launch);
  return { worker, launch };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean) {
  for (const end = Date.now() + 5000; Date.now() < end;) {
    if (check()) return;
    await pause(20);
  }
  throw new Error('condition did not arrive');
}
beforeEach(() => { process.env['REV_HOME'] = mkdtempSync(join(tmpdir(), 'gp-interrupt-')); });

describe('exact active-worker interruption (GP H-2630)', () => {
  it('returns an exact-launch confirmation through the Prime CLI', async () => {
    const t = target();
    const dir = process.env['REV_HOME']!;
    writeFileSync(join(dir, 'roster.toml'), '[global]\nhelmo_cli="/tmp/h"\nhelmo_mcp_server="/tmp/m"\n[loops.builder]\nworkstream="test"\ncwd="/tmp"\nruntime="mock"\n');
    const ready = join(dir, 'ready');
    const run = spawnSession(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setTimeout(() => {}, 2000)`], { cwd: dir, env: process.env, interrupt: t });
    await until(() => existsSync(ready));
    const cli = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '../src/cli.ts'), 'team', 'interrupt', t.worker, '--launch', t.launch, '--installation', dir], {
      cwd: join(import.meta.dirname, '..'), env: { ...process.env, REV_COMMAND_NAME: 'gp-rev', REV_LOOP: 'prime' },
    });
    let output = '', error = '';
    cli.stdout.on('data', (b) => { output += b; });
    cli.stderr.on('data', (b) => { error += b; });
    const code = await new Promise((r) => cli.on('close', r));
    await run;
    expect(error).toBe('');
    expect(code).toBe(0);
    expect(JSON.parse(output.trim().split('\n').at(-1)!)).toMatchObject({ ...t, state: 'interrupted', group_absent: true });
  });

  it('ends a delayed session, preserves already-completed effects, leaves its sibling running and retains STOP', async () => {
    const t = target();
    const sibling = target('builder-product', 'sibling-launch');
    const dir = process.env['REV_HOME']!;
    const ready = join(dir, 'ready'), marker = join(dir, 'never-started'), other = join(dir, 'sibling-marker');
    const run = spawnSession(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(ready)}, 'already done'); setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad'), 1500)`], { cwd: dir, env: process.env, interrupt: t });
    const otherRun = spawnSession(process.execPath, ['-e', `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(other)}, 'ok'), 500)`], { cwd: dir, env: process.env, interrupt: sibling });
    await until(() => existsSync(ready));
    requestInterrupt(t);
    const receipt = await waitInterrupt(t);
    expect(receipt.state).toBe('interrupted');
    expect(receipt.group_absent).toBe(true);
    expect((await run).signal).toBe('SIGTERM');
    expect((await otherRun).status).toBe(0);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(ready, 'utf8')).toBe('already done');
    expect(sGet('builder-product', 'STOP')).toBeNull();
    expect(JSON.parse(sGet('builder', 'STOP')!).interrupt_launch).toBe(t.launch);
    expect(teamResume(['builder']).refused).toEqual(['builder']); // cleanup is not settled yet
    settleLaunch(t.worker, t.launch, 'quarantined');
    expect(teamResume(['builder']).resumed).toEqual(['builder']); // explicit recovery
    expect(() => requestInterrupt(t)).toThrow(/not active/);
  });

  it('rejects an unknown launch without stopping another active session', () => {
    const t = target();
    const owner = ownInterrupt(t);
    expect(() => requestInterrupt({ worker: t.worker, launch: 'unknown' })).toThrow(/not active/);
    expect(() => requestInterrupt({ worker: 'builder-product', launch: t.launch })).toThrow(/not active/);
    expect(owner.poll()).toBe(false);
    expect(sGet(t.worker, 'STOP')).toBeNull();
    owner.finish(true);
    expect(() => requestInterrupt(t)).toThrow(/not active/);
  });

  it('does not consume a request from a replaced owner or overwrite a foreign STOP', () => {
    const t = target();
    ownInterrupt(t);
    requestInterrupt(t);
    const replacement = ownInterrupt(t);
    expect(replacement.poll()).toBe(false);
    replacement.finish(true);
    const fresh = target('builder', 'fresh-launch');
    const owner = ownInterrupt(fresh);
    sSet('builder', 'STOP', 'operator stop\n');
    requestInterrupt(fresh);
    expect(owner.poll()).toBe(true);
    owner.finish(false);
    expect(sGet('builder', 'STOP')).toBe('operator stop\n');
    expect(interruptReceipt(fresh)?.state).toBe('failed');
  });

  it('escalates a child ignoring TERM and never reports a clean interruption before group absence', async () => {
    const t = target();
    const dir = process.env['REV_HOME']!;
    const ready = join(dir, 'ready');
    const run = spawnSession(process.execPath, ['-e', `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000)`], { cwd: dir, env: process.env, interrupt: t });
    await until(() => existsSync(ready));
    requestInterrupt(t);
    expect(interruptReceipt(t)).toBeNull();
    expect((await waitInterrupt(t)).state).toBe('interrupted');
    expect((await run).signal).toBe('SIGKILL');
  });

  it('leaves ordinary STOP graceful: its in-flight session finishes', async () => {
    const t = target();
    const dir = process.env['REV_HOME']!, marker = join(dir, 'finished');
    const run = spawnSession(process.execPath, ['-e', `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'ok'), 200)`], { cwd: dir, env: process.env, interrupt: t });
    sSet(t.worker, 'STOP', 'graceful\n');
    expect((await run).status).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(interruptReceipt(t)).toBeNull();
  });

  it('keeps an interrupted launch nonclean even when the child handles TERM with exit zero', async () => {
    const t = target();
    const dir = process.env['REV_HOME']!;
    const ready = join(dir, 'ready');
    const script = join(dir, 'cooperative.cjs');
    writeFileSync(script, `process.on('SIGTERM', () => process.exit(0)); require('fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`);
    const loop = { name: t.worker, seat: 'builder', runtime: 'mock', model: 'mock', version: '0', cwd: dir,
      mock_cmd: `exec '${process.execPath}' '${script}'` } as LoopConfig;
    const run = runSession({} as GlobalConfig, loop, 'test', 'mock', undefined, undefined, launchGroupFile(t.worker, t.launch), undefined, t.launch);
    await until(() => existsSync(ready));
    requestInterrupt(t);
    const result = await run;
    expect(result.cls).toBe('failure');
    expect(result.rc).toBe(1);
    expect(result.outputTail).toContain('Explicit interruption: interrupted');
    expect(interruptReceipt(t)?.group_absent).toBe(true);
  });
});
