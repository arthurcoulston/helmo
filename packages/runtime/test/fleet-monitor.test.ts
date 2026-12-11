import { describe, expect, it } from 'vitest';
import { reconcileWatch } from '../src/fleet-monitor.js';
import { launchdWatch, systemdWatch } from '../src/service.js';

describe('fleet watchdog episodes', () => {
  const signal = { key: 'idle:worker:H-1', kind: 'idle' as const, reason: 'H-1 still launchable' };
  const observed = { signals: [signal], unknown: [] };
  it('times from the first sighting and clears on recovery or pickup', () => {
    const first = reconcileWatch([], observed, 0);
    expect(reconcileWatch(first, observed, 1000)[0]?.since).toBe(0);
    expect(reconcileWatch(first, { signals: [], unknown: [] }, 2000)).toEqual([]);
    expect(reconcileWatch(first, { signals: [{ ...signal, key: 'idle:worker:H-2' }], unknown: [] }, 3000)[0]?.since).toBe(3000);
  });
  it('does not count unknown time toward a wake or duplicate a delivered wake', () => {
    const first = reconcileWatch([], observed, 0);
    const unknown = { signals: [], unknown: ['idle:worker:'] };
    expect(reconcileWatch(reconcileWatch(first, unknown, 1000), observed, 2000)[0]?.since).toBe(2000);
    const filed = [{ ...first[0]!, ticket: 'H-2' }];
    expect(reconcileWatch(reconcileWatch(filed, unknown, 1000), observed, 2000)[0]?.ticket).toBe('H-2');
  });
});

describe('installed watcher is independent of the supervisor', () => {
  const opts = { home: '/fixture/runtime home', label: 'dev.fixture', path: '/usr/bin:/bin', release: '/fixture/selection.json',
    binding: '/fixture/binding.json', logPath: '/fixture/watch.log' };
  it('runs the stable launcher on a launchd interval rather than KeepAlive', () => {
    const plist = launchdWatch('/usr/bin/node', '/fixture/launch.mjs', opts);
    expect(plist).toContain('<key>StartInterval</key><integer>60</integer>');
    expect(plist).toContain('<string>watch</string>');
    expect(plist).toContain('<key>HELMO_BINDING</key><string>/fixture/binding.json</string>');
    expect(plist).not.toContain('KeepAlive');
  });
  it('has a oneshot service and a user timer without a supervisor dependency', () => {
    const { definition, timer } = systemdWatch('/usr/bin/node', '/fixture/runtime home/launch.mjs', opts);
    expect(definition).toContain('ExecStart="/usr/bin/node" "/fixture/runtime home/launch.mjs" watch');
    expect(definition).toContain('Environment="REV_HOME=/fixture/runtime home"');
    expect(definition).not.toMatch(/After=|Requires=|PartOf=/);
    expect(timer).toContain('OnUnitInactiveSec=60s');
  });
});
