import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { endSessionGroup } from '../src/shim.js';

const missing = () => { throw Object.assign(new Error('absent'), { code: 'ESRCH' }); };
const denied = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };

function fixture(probe: () => void, signal: (value: NodeJS.Signals) => void = () => {}) {
  const signals: NodeJS.Signals[] = [];
  let pauses = 0;
  return {
    signals,
    get pauses() { return pauses; },
    io: {
      platform: 'darwin' as NodeJS.Platform,
      kill: (group: number, value: NodeJS.Signals | 0) => {
        expect(group).toBe(-123);
        if (value === 0) probe();
        else { signals.push(value); signal(value); }
        return true;
      },
      pause: () => { pauses++; },
    },
  };
}

describe('session group completion receipt (GP H-2619)', () => {
  it('accepts only positive absence without sending a signal', () => {
    const f = fixture(missing);
    expect(endSessionGroup(123, f.io)).toBe(true);
    expect(f.signals).toEqual([]);
  });

  it.each(['EPERM', 'EACCES', 'EIO', undefined])('retains an unknown group on %s', (code) => {
    const f = fixture(() => { throw Object.assign(new Error('unknown'), { code }); });
    expect(endSessionGroup(123, f.io)).toBe(false);
    expect(f.signals).toEqual([]);
  });

  it.each([undefined, 0, -1, NaN, 1.5, Infinity])('refuses invalid group %s without probing', (pid) => {
    const f = fixture(() => { throw new Error('must not probe'); });
    expect(endSessionGroup(pid, f.io)).toBe(false);
    expect(f.signals).toEqual([]);
  });

  it('does not certify process-group completion on Windows', () => {
    const f = fixture(missing);
    expect(endSessionGroup(123, { ...f.io, platform: 'win32' })).toBe(false);
  });

  it('confirms an exit after TERM', () => {
    let absent = false;
    const f = fixture(() => { if (absent) missing(); }, () => { absent = true; });
    expect(endSessionGroup(123, f.io)).toBe(true);
    expect(f.signals).toEqual(['SIGTERM']);
  });

  it('waits for observed absence after KILL rather than treating the signal as proof', () => {
    let killed = false, postKillProbes = 0;
    const f = fixture(() => { if (killed && ++postKillProbes >= 3) missing(); },
      (value) => { if (value === 'SIGKILL') killed = true; });
    expect(endSessionGroup(123, f.io)).toBe(true);
    expect(f.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(postKillProbes).toBe(3);
  });

  it('bounds its waits and retains a group that survives both signals', () => {
    const f = fixture(() => {});
    expect(endSessionGroup(123, f.io)).toBe(false);
    expect(f.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(f.pauses).toBe(80);
  });

  it('never escalates an observation that became unknown during the TERM grace', () => {
    let sent = false;
    const f = fixture(() => { if (sent) denied(); }, () => { sent = true; });
    expect(endSessionGroup(123, f.io)).toBe(false);
    expect(f.signals).toEqual(['SIGTERM']);
  });

  it('confirms the group disappearing between probe and signal', () => {
    let absent = false;
    const f = fixture(() => { if (absent) missing(); }, () => { absent = true; missing(); });
    expect(endSessionGroup(123, f.io)).toBe(true);
  });

  it('does not turn a denied signal into a completion receipt', () => {
    const f = fixture(() => {}, denied);
    expect(endSessionGroup(123, f.io)).toBe(false);
    expect(f.signals).toEqual(['SIGTERM']);
  });

  it.skipIf(process.platform === 'win32')('observes a real detached group exit', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true, stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
      // Node must reap the child asynchronously before kill(group, 0) can
      // positively report absence; the synchronous bounded receipt may first
      // return false for a killed child that is not yet reaped.
      endSessionGroup(child.pid);
      await exited;
      expect(endSessionGroup(child.pid)).toBe(true);
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* absent */ }
    }
  }, 15_000);
});
