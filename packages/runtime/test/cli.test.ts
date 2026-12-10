import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StartupReceipt } from '../src/startup-context.js';

const REV_CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const GP_REV_CLI = join(import.meta.dirname, '..', 'bin', 'gp-rev.js');
const ROOT = join(import.meta.dirname, '..');

function rev(home: string, args: string[]) {
  return spawnSync('npx', ['tsx', REV_CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, REV_HOME: home },
  });
}

function roster(): string {
  const home = mkdtempSync(join(tmpdir(), 'rev-cli-'));
  writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[loops.alpha]
workstream = "test"
cwd = "/tmp"
runtime = "mock"
`);
  return home;
}

describe('redeploy with unavailable process inspection (GP H-2554)', () => {
  function probe(home: string, code: string, args: string[]) {
    const preload = join(home, 'probe.mjs');
    writeFileSync(preload, `const kill = process.kill; process.kill = function(pid, signal) {
      if (pid === 424242 && signal === 0) throw Object.assign(new Error('probe unavailable'), { code: '${code}' });
      return kill.call(process, pid, signal);
    };`);
    return spawnSync(process.execPath, ['--import', preload, '--import', 'tsx', REV_CLI, ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 10000, env: { ...process.env, REV_HOME: home },
    });
  }

  function markedHome() {
    const home = roster();
    mkdirSync(join(home, 'state', 'supervisor'), { recursive: true });
    writeFileSync(join(home, 'state', 'supervisor', 'RUNNING'), '424242\ncmd /rev/cli.js run\n');
    return home;
  }

  it('submits the request on EPERM without claiming liveness or permitting duplicate startup', () => {
    const home = markedHome();
    const request = probe(home, 'EPERM', ['redeploy', '--ticket', 'H-2554', '--reason', 'test denied probe']);
    expect(request.status).toBe(0);
    expect(request.stdout).toContain('without confirming liveness');
    expect(request.stdout).toContain('Redeploy requested. If the marked supervisor is still running');
    expect(readFileSync(join(home, 'state', 'supervisor', 'REDEPLOY'), 'utf8')).toContain('ticket=H-2554');
    const startup = probe(home, 'EPERM', ['run']);
    expect(startup.status).not.toBe(0);
    expect(startup.stderr).toContain('A supervisor is already running (PID 424242)');
  });

  it('refuses a genuinely absent process without writing a request', () => {
    const home = markedHome();
    const request = probe(home, 'ESRCH', ['redeploy']);
    expect(request.status).toBe(1);
    expect(request.stderr).toContain('No supervisor running');
    expect(existsSync(join(home, 'state', 'supervisor', 'REDEPLOY'))).toBe(false);
  });

  it('reports denied fleet observations as unknown without creating or clearing stall episodes (GP H-2532)', () => {
    const home = markedHome();
    const work = join(home, 'work.mjs');
    writeFileSync(work, `console.log(JSON.stringify({tickets:[{id:'H-1',assignee:'alpha',workstream:'test',lane:'harness'}]}));`);
    writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "${work}"
helmo_mcp_server = "/tmp/helmo-server.js"
[loops.alpha]
workstream = "test"
cwd = "${join(home, 'alpha')}"
runtime = "mock"
lane = "harness"
[loops.beta]
seat = "alpha"
workstream = "test"
cwd = "${join(home, 'beta')}"
runtime = "mock"
lane = "product"
`);
    for (const name of ['alpha', 'beta']) {
      mkdirSync(join(home, 'state', name), { recursive: true });
      writeFileSync(join(home, 'state', name, 'RUNNING'), '424242\ncmd /rev/cli.js run\n');
    }
    const episodes = join(home, 'state', 'supervisor', 'stalled-work.json');
    const prior = JSON.stringify({ format: 1, episodes: [{ id: 'unavailable_seat:H-previous', checks: 7 }] });
    writeFileSync(episodes, prior);
    const denied = probe(home, 'EPERM', ['status', '--json']);
    expect(denied.status, denied.stderr).toBe(0);
    const status = JSON.parse(denied.stdout);
    expect(status.supervisor).toBe('unobservable');
    expect(status.loops.map((l: { state: string }) => l.state)).toEqual(['UNKNOWN', 'UNKNOWN']);
    expect(status.unserved_lanes).toBe(null);
    expect(status.unavailable_seats).toBe(null);
    expect(status.ready_without_progress).toBe(null);
    expect(status.stalled_work).toBe(null);
    expect(readFileSync(episodes, 'utf8')).toBe(prior);

    const text = probe(home, 'EPERM', ['status']);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain('supervisor: unobservable');
    expect(text.stdout).toContain('STALL EPISODES: unknown — complete observation unavailable; prior state preserved');
    expect(text.stdout).not.toContain('STALL EPISODES: unreadable');
    expect(text.stdout).not.toContain('is UNKNOWN; coordinator');
    expect(readFileSync(episodes, 'utf8')).toBe(prior);

    const dead = JSON.parse(probe(home, 'ESRCH', ['status', '--json']).stdout);
    expect(dead.supervisor).toBe('down');
    expect(dead.loops.map((l: { state: string }) => l.state)).toEqual(['CRASHED', 'CRASHED']);
    expect(dead.unavailable_seats[0].reason).toContain('alpha is CRASHED');
    expect(dead.stalled_work.some((e: { id: string }) => e.id === 'unavailable_seat:H-1')).toBe(true);

    writeFileSync(join(home, 'state', 'alpha', 'STOP'), 'operator');
    writeFileSync(join(home, 'state', 'beta', 'HOLD'), 'operator');
    const held = JSON.parse(probe(home, 'EPERM', ['status', '--json']).stdout);
    expect(held.loops.map((l: { state: string }) => l.state)).toEqual(['STOP', 'HOLD']);
    expect(held.unavailable_seats).toEqual([]);
    expect(held.stalled_work).toEqual([]);
  }, 30_000);
});

// R-56's population reader at the surface an operator types. The arithmetic is
// context-inventory.test.ts's; what this owns is that a mistyped bound reaches
// the operator as one named line and a non-zero status, rather than as a
// RangeError trace with nothing on stdout (H-3817).
describe('context-inventory (R-56 H-3817)', () => {
  it('refuses a bound it cannot read by name, not as a stack trace', () => {
    const home = roster();
    const bad = rev(home, ['context-inventory', 'alpha', '--to', 'banana']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('--to');
    expect(bad.stderr).not.toContain('    at ');
    expect(bad.stdout).toBe('');
  });
});

describe('context-coverage (R-45 H-3581)', () => {
  function claudeRoster(): string {
    const home = mkdtempSync(join(tmpdir(), 'rev-cov-cli-'));
    writeFileSync(join(home, 'PROFILE.md'), '---\ncap_tokens: 500\n---\nthe seat itself\n');
    writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[loops.alpha]
workstream = "test"
cwd = "/tmp"
provider = "claude"
model = "claude-opus-5"
constitution = "${join(home, 'PROFILE.md')}"
`);
    return home;
  }

  it('reports a path that has never run as stale, and leaves a non-zero status', () => {
    const result = rev(claudeRoster(), ['context-coverage', '--no-inventory']);
    const reading = JSON.parse(result.stdout) as {
      schema: string; summary: Record<string, number>;
      paths: { seat: string; runtime: string; state: string; supported: boolean }[];
    };

    // A finding is worth an exit code: whatever runs this on a timer learns it
    // without parsing the document.
    expect(result.status).toBe(1);
    expect(reading.schema).toBe('helmo.context-coverage.v1');
    expect(reading.paths.find(p => p.seat === 'alpha')).toMatchObject({ runtime: 'claude', state: 'stale', supported: true });
    // And the gap that belongs to no seat is in the document rather than absent.
    expect(reading.paths.find(p => p.runtime === 'summon')).toMatchObject({ state: 'unsupported', supported: false });
    expect(reading.summary.stale).toBe(1);
  });

  it('narrows to one seat, and refuses a name the roster does not have', () => {
    const home = claudeRoster();
    const one = rev(home, ['context-coverage', 'alpha', '--no-inventory']);
    expect(JSON.parse(one.stdout).paths.map((p: { runtime: string }) => p.runtime)).toEqual(['claude']);

    const unknown = rev(home, ['context-coverage', 'nobody']);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("Unknown loop 'nobody'");
  });
});

describe('startup-context (R-55 H-3573)', () => {
  function claudeRoster(): string {
    const home = mkdtempSync(join(tmpdir(), 'rev-startup-cli-'));
    writeFileSync(join(home, 'PROFILE.md'), 'the seat itself\n');
    writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[loops.alpha]
workstream = "test"
cwd = "/tmp"
provider = "claude"
model = "claude-opus-5"
constitution = "${join(home, 'PROFILE.md')}"
`);
    return home;
  }

  /** A receipt as the store holds one: filed under the sha256 of its launch
   *  id, which is what makes `--launch` and `--diff` answerable by key.
   *
   *  Nothing in it is retained. `not_retained` content resolves without a blob
   *  store, so these cases stay about the exit code and the refusal line —
   *  test/startup-context.test.ts owns what the blobs do. */
  function fileReceipt(home: string, launchId: string, over: Partial<StartupReceipt> = {}): void {
    const unretained = { sha256: null, bytes: 0, retention: 'not_retained' as const, reason: 'a fixture about the reading, not the bytes' };
    const receipt = {
      schema: 'helmo.startup-context.v1', format: 1,
      id: `fixture.rev/alpha/${launchId}`, installation: 'fixture.rev', seat: 'alpha',
      launch_id: launchId, recorded_at: '2026-10-29T13:00:00.000Z',
      runtime: 'claude', provider: 'claude', model: 'claude-opus-5', cwd: '/tmp',
      association: { ticket_id: 'H-3641', basis: 'claimed', detail: 'a fixture launch' },
      versions: { rev_release: '2026.10-30', rev_commit: null, rev_dirty: null, adapter: 'claude', adapter_route: 'fixture', host_cli_version: null },
      sources: [{
        order: 1, path: join(home, 'PROFILE.md'), role: 'constitution', claim: 'supplied',
        channel: 'fixture', inclusion_reason: 'the seat itself', state: 'read', content: unretained,
      }],
      composed: { sha256: null, bytes: null, channel: 'fixture', reconstructable: false },
      iteration_prompt: { ...unretained, channel: 'fixture' },
      repos: [], tools: { channel: 'fixture', servers: [], excluded: 'nothing, in a fixture' },
      unknowns: [], recording: { state: 'complete', errors: [] },
      ...over,
    } as StartupReceipt;
    const dir = join(home, 'state', 'alpha', 'startup');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${createHash('sha256').update(launchId, 'utf8').digest('hex')}.json`), `${JSON.stringify(receipt, null, 1)}\n`);
  }

  it('reads an installation with no receipts yet without claiming one', () => {
    const home = claudeRoster();
    const result = rev(home, ['startup-context']);
    const reading = JSON.parse(result.stdout) as {
      schema: string; retention: { days: number; store: string }; receipts: unknown[]; summary: Record<string, number>; scope: string;
    };

    // An empty record is not a finding: nothing has launched. The policy and
    // the store are disclosed on every reading, so an operator asking what is
    // kept never has to find the code.
    expect(result.status).toBe(0);
    expect(reading.schema).toBe('helmo.startup-context.reading.v1');
    expect(reading.receipts).toEqual([]);
    expect(reading.retention.days).toBe(90);
    expect(reading.retention.store).toContain('context-blobs');
    expect(reading.scope).toContain('not what the session read');
    // And the read created nothing. Asking a seat what it was handed used to
    // bring that seat's store into being, so reading another seat's receipts
    // wrote to its home (H-3637, finding 5).
    expect(existsSync(join(home, 'state'))).toBe(false);
  });

  it('refuses a selector that matched nothing, while a bare empty read stays green', () => {
    const home = claudeRoster();

    // A selector names ONE thing. Empty is the right answer for a seat or an
    // installation and the wrong one here: a script asking after a launch
    // could not tell "no such launch" from "nothing to say" (H-3637,
    // finding 6).
    const launch = rev(home, ['startup-context', '--launch', 'launch-404']);
    expect(launch.status).toBe(1);
    expect(launch.stderr).toContain('No startup receipt for launch launch-404');

    const ticket = rev(home, ['startup-context', 'alpha', '--ticket', 'H-999999']);
    expect(ticket.status).toBe(1);
    expect(ticket.stderr).toContain('naming ticket H-999999 on seat alpha');

    fileReceipt(home, 'launch-1');
    const hit = rev(home, ['startup-context', '--launch', 'launch-1']);
    expect(hit.status, hit.stderr).toBe(0);
    expect(JSON.parse(hit.stdout).receipts).toHaveLength(1);
  });

  it('goes red on a partial receipt, and names a receipt filed under the wrong launch', () => {
    const home = claudeRoster();
    fileReceipt(home, 'launch-1');
    const ok = rev(home, ['startup-context', 'alpha']);
    expect(ok.status, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout).status).toBe('ok');

    // A store obstructed on every launch records `partial` forever, so leaving
    // it green is a health probe that cannot see the failure it exists for
    // (H-3637, finding 7). `degraded` and `failed` share the exit code; the
    // status word on stdout is what tells them apart.
    fileReceipt(home, 'launch-1', { recording: { state: 'partial', errors: ['the blob store refused the write'] } });
    const partial = rev(home, ['startup-context', 'alpha']);
    expect(partial.status).toBe(1);
    const reading = JSON.parse(partial.stdout) as { status: string; summary: Record<string, number> };
    expect(reading.status).toBe('degraded');
    expect(reading.summary.partial).toBe(1);

    // A receipt found under one launch's hash and naming another is a store
    // that cannot answer by key. The refusal was right and reached the
    // operator as a stack trace (H-3637, finding 2).
    fileReceipt(home, 'launch-2', { launch_id: 'launch-1' });
    const diff = rev(home, ['startup-context', 'alpha', '--diff', 'launch-2', '--b', 'launch-1']);
    expect(diff.status).toBe(1);
    expect(diff.stderr).toContain('names launch launch-1, not launch-2');
    expect(diff.stderr).not.toContain('    at ');
  });

  it('is a dry report when told to prune, and refuses a diff it has no second half for', () => {
    const home = claudeRoster();
    const pruned = JSON.parse(rev(home, ['startup-context', '--prune']).stdout) as { applied: boolean; dropped: unknown[] };
    expect(pruned.applied).toBe(false);
    expect(pruned.dropped).toEqual([]);

    const diff = rev(home, ['startup-context', 'alpha', '--diff', 'launch-1']);
    expect(diff.status).toBe(1);
    expect(diff.stderr).toContain('startup-context');
  });
});

describe('gp-rev instance binding (H-2277)', () => {
  it('always reads ~/.rev-gp, even when the caller supplies another REV_HOME', () => {
    const home = mkdtempSync(join(tmpdir(), 'gp-rev-cli-'));
    const gpHome = join(home, '.rev-gp');
    const crossedHome = roster();
    writeFileSync(join(home, '.keep'), '');
    mkdirSync(gpHome);
    writeFileSync(join(gpHome, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[loops.builder]
workstream = "goodplumb"
cwd = "/tmp"
runtime = "mock"
`);

    const result = spawnSync(process.execPath, [GP_REV_CLI, 'status'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, REV_HOME: crossedHome, REV_TEST_SOURCE: '1' },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('builder');
    expect(result.stdout).not.toContain('alpha');
  });
});

describe('Prime team control (H-2301)', () => {
  function gp(home: string, args: string[], prime = true) {
    return spawnSync(process.execPath, [GP_REV_CLI, ...args], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME: home, REV_LOOP: prime ? 'prime' : 'builder', REV_TEST_SOURCE: '1' },
    });
  }

  it('stops and resumes only Prime-owned stops while preserving holds', () => {
    const home = mkdtempSync(join(tmpdir(), 'gp-team-'));
    const gpHome = join(home, '.rev-gp'); mkdirSync(gpHome);
    writeFileSync(join(gpHome, 'roster.toml'), `[global]\nhelmo_cli = "/tmp/h"\nhelmo_mcp_server = "/tmp/m"\n[loops.prime]\nworkstream="governance"\ncwd="/tmp"\nruntime="mock"\n[loops.builder]\nworkstream="goodplumb"\ncwd="/tmp"\nruntime="mock"\n`);
    expect(gp(home, ['team', 'stop', 'all']).status).toBe(0);
    expect(existsSync(join(gpHome, 'state', 'builder', 'STOP'))).toBe(true);
    expect(existsSync(join(gpHome, 'state', 'prime', 'STOP'))).toBe(true);
    writeFileSync(join(gpHome, 'state', 'builder', 'HOLD'), 'cyber\n');
    expect(gp(home, ['team', 'resume', 'all']).status).toBe(1);
    expect(existsSync(join(gpHome, 'state', 'builder', 'STOP'))).toBe(true);

    writeFileSync(join(gpHome, 'state', 'builder', 'STOP'), '');
    expect(gp(home, ['team', 'stop', 'builder']).status).toBe(1);
    expect(readFileSync(join(gpHome, 'state', 'builder', 'STOP'), 'utf8')).toBe('');
  });

  it('reaches every worker of a pooled role (H-676)', () => {
    const home = mkdtempSync(join(tmpdir(), 'gp-team-role-'));
    const gpHome = join(home, '.rev-gp'); mkdirSync(gpHome);
    writeFileSync(join(gpHome, 'roster.toml'), `[global]\nhelmo_cli = "/tmp/h"\nhelmo_mcp_server = "/tmp/m"\n[loops.prime]\nworkstream="governance"\ncwd="/tmp/p"\nruntime="mock"\n[loops.builder]\nworkstream="goodplumb"\ncwd="/tmp/b"\nruntime="mock"\n[loops.builder-product]\nseat="builder"\nworkstream="goodplumb"\ncwd="/tmp/bp"\nruntime="mock"\n`);
    expect(gp(home, ['team', 'stop', 'builder']).status).toBe(0);
    expect(existsSync(join(gpHome, 'state', 'builder', 'STOP'))).toBe(true);
    expect(existsSync(join(gpHome, 'state', 'builder-product', 'STOP'))).toBe(true);
    expect(existsSync(join(gpHome, 'state', 'prime', 'STOP'))).toBe(false);
    expect(gp(home, ['team', 'resume', 'builder']).status).toBe(0);
    expect(existsSync(join(gpHome, 'state', 'builder-product', 'STOP'))).toBe(false);
  });

  it('refuses non-Prime callers', () => {
    const home = mkdtempSync(join(tmpdir(), 'gp-team-auth-'));
    const gpHome = join(home, '.rev-gp'); mkdirSync(gpHome);
    writeFileSync(join(gpHome, 'roster.toml'), `[global]\nhelmo_cli="/tmp/h"\nhelmo_mcp_server="/tmp/m"\n`);
    expect(gp(home, ['team', 'stop', 'all'], false).status).toBe(1);
  });
});

// H-676: with pool workers a role is several loops, and its first worker
// usually keeps the role's name. A control aimed at the role has to reach all
// of them; one aimed at a single worker has to leave its siblings alone.
// Each case spawns the CLI up to five times in series: 1.7s alone, 6.5s in
// the full parallel suite (H-671), so vitest's 5s default measured the host.
describe('role-level control of pool workers (H-676)', { timeout: 20_000 }, () => {
  function pool(): string {
    const home = mkdtempSync(join(tmpdir(), 'rev-pool-cli-'));
    const loop = (name: string, extra = '') => `[loops.${name}]\n${extra}workstream = "w"\ncwd = "${join(home, name)}"\nruntime = "mock"\n`;
    writeFileSync(join(home, 'roster.toml'), `[global]\nhelmo_cli = "/tmp/h"\nhelmo_mcp_server = "/tmp/m"\n${loop('builder')}${loop('builder-harness', 'seat = "builder"\nproject = "R-29"\n')}${loop('reviewer')}`);
    return home;
  }
  const stopped = (home: string, name: string) => existsSync(join(home, 'state', name, 'STOP'));

  it('stops and resumes every worker of a pooled role, and no other seat', () => {
    const home = pool();
    const stop = rev(home, ['stop', 'builder']);
    expect(stop.status, stop.stderr).toBe(0);
    expect(stop.stdout).toContain("STOP set for 'builder', 'builder-harness'");
    expect([stopped(home, 'builder'), stopped(home, 'builder-harness'), stopped(home, 'reviewer')]).toEqual([true, true, false]);

    writeFileSync(join(home, 'state', 'builder-harness', 'HOLD'), 'operator\n');
    expect(rev(home, ['resume', 'builder']).status).toBe(0);
    expect([stopped(home, 'builder'), stopped(home, 'builder-harness')]).toEqual([false, false]);
    expect(existsSync(join(home, 'state', 'builder-harness', 'HOLD'))).toBe(false);
  });

  it('narrows to the one loop of that name with --worker', () => {
    const home = pool();
    expect(rev(home, ['stop', 'builder', '--worker']).status).toBe(0);
    expect([stopped(home, 'builder'), stopped(home, 'builder-harness')]).toEqual([true, false]);
    expect(rev(home, ['pace', 'builder-harness', 'park']).status).toBe(0);
    expect(existsSync(join(home, 'state', 'builder', 'PACE'))).toBe(false);
    expect(rev(home, ['pace', 'builder', 'park']).status).toBe(0);
    expect(existsSync(join(home, 'state', 'builder', 'PACE'))).toBe(true);
  });

  it('prints each loop with its seat and claim scope under status --json', () => {
    const home = pool();
    rev(home, ['stop', 'builder-harness']);
    const result = rev(home, ['status', '--json']);
    expect(result.status, result.stderr).toBe(0);
    const status = JSON.parse(result.stdout) as { supervisor: string; loops: Record<string, unknown>[] };
    expect(status.supervisor).toBe('down');
    expect(status.loops.map(({ loop, seat, pool, state, workstream, project }) => ({ loop, seat, pool, state, workstream, project }))).toEqual([
      { loop: 'builder', seat: 'builder', pool: true, state: 'halted', workstream: 'w', project: null },
      { loop: 'builder-harness', seat: 'builder', pool: true, state: 'STOP', workstream: 'w', project: 'R-29' },
      { loop: 'reviewer', seat: 'reviewer', pool: false, state: 'halted', workstream: 'w', project: null },
    ]);
  });
});

describe('rev command arguments (H-810)', () => {
  it.each(['run', 'stop', 'resume', 'pace', 'tail'])('honours %s --help before loading the roster or treating it as a loop', (command) => {
    const home = join(tmpdir(), `rev-cli-missing-${command}-${process.pid}`);
    const result = rev(home, [command, '--help']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`usage: rev ${command}`);
    expect(result.stderr).toBe('');
    expect(existsSync(join(home, 'state'))).toBe(false);
  });

  it.each([
    ['run', 'missing'],
    ['stop', 'missing'],
    ['resume', 'missing'],
    ['pace', 'missing', '1'],
    ['tail', 'missing'],
  ])('refuses an unknown loop before %s changes state', (...args) => {
    const home = roster();
    const result = rev(home, args);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unknown loop 'missing'. Roster has: alpha");
    expect(existsSync(join(home, 'state', 'missing'))).toBe(false);
  });
});

// H-1152: Meetings runs a seat's session without being its loop. These cover
// the boundary the command has to hold — the seat stamp and the two facts rev
// cannot know for a seat with no loop — rather than the JSON shape, which
// test/shim.test.ts owns.
describe('rev session-spec (H-1152)', () => {
  function seatRoster(): { home: string; constitution: string } {
    const home = mkdtempSync(join(tmpdir(), 'rev-spec-cli-'));
    const constitution = join(home, 'PROFILE.md');
    writeFileSync(constitution, 'I am alpha.\n');
    writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[providers.claude.models]
high = "claude-fable-5-1"

[loops.alpha]
workstream = "test"
cwd = "/tmp"
provider = "claude"
tier = "high"
constitution = "${constitution}"
version = "0.4"
`);
    return { home, constitution };
  }

  it('resolves the asked-for tier and stamps the actor the caller named', () => {
    const { home } = seatRoster();
    const result = rev(home, ['session-spec', 'alpha', '--tier', 'high', '--session', 'meeting:t7']);

    expect(result.status, result.stderr).toBe(0);
    const spec = JSON.parse(result.stdout);
    expect(spec.model).toBe('claude-fable-5-1');
    expect(spec.in_roster).toBe(true);
    expect(JSON.parse(spec.mcp_servers.helmo.env.HELMO_ACTOR).session).toBe('meeting:t7');
  });

  // Same spelling gap as `--installation`, on the flags a command reads for
  // itself: `--tier=high` used to leave `--tier` unseen, so the command ran on
  // a default it was explicitly told not to take (H-2526).
  it('reads --<flag>=<value> as well as the space-separated spelling', () => {
    const { home } = seatRoster();
    const result = rev(home, ['session-spec', 'alpha', '--tier=high', '--session=meeting:t7']);

    expect(result.status, result.stderr).toBe(0);
    const spec = JSON.parse(result.stdout);
    expect(spec.model).toBe('claude-fable-5-1');
    expect(JSON.parse(spec.mcp_servers.helmo.env.HELMO_ACTOR).session).toBe('meeting:t7');
  });

  // Defaulting the stamp would let a consumer sign as `rev:<seat>` by
  // omission, and its Helm writes would read as the loop's own hold (H-558).
  it('refuses without --session rather than defaulting to the loop seat stamp', () => {
    const { home } = seatRoster();
    const result = rev(home, ['session-spec', 'alpha', '--tier', 'high']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--session');
    expect(result.stdout).toBe('');
  });

  // The stamp the command used to only warn about: composing it would hand a
  // consumer the seat's hold and the answer gate's read of `rev:` as an
  // unattended iteration (H-3622). The padded spelling is refused too,
  // because the gate trims before it tests the prefix.
  it.each(['rev:alpha', ' rev:alpha'])('refuses --session %j, the loop seat stamp it cannot compose', (session) => {
    const { home } = seatRoster();
    const result = rev(home, ['session-spec', 'alpha', '--tier', 'high', '--session', session]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rev:<seat>');
    expect(result.stdout).toBe('');
  });

  it('composes a seat with no roster loop from --cwd and --constitution, and says so', () => {
    const { home, constitution } = seatRoster();
    const result = rev(home, [
      'session-spec', 'herald', '--tier', 'high', '--session', 'meeting:t8',
      '--cwd', '/tmp', '--constitution', constitution,
    ]);

    expect(result.status, result.stderr).toBe(0);
    const spec = JSON.parse(result.stdout);
    expect(spec.seat).toBe('herald');
    expect(spec.in_roster).toBe(false);
    expect(JSON.parse(spec.mcp_servers.helmo.env.HELMO_ACTOR).name).toBe('herald');
  });

  // H-3912: the required-instruction refusal (H-3896) is satisfiable on the
  // roster route by adding a skills line, and on THIS route by nothing at all
  // — there is no [loops.herald] and no --skills flag — so it stopped the
  // meetings room from composing herald or walker. The command derives the
  // bodies from the constitution it was handed and composes them.
  it('composes a loopless seat\'s required instructions instead of refusing them', () => {
    const { home } = seatRoster();
    const crew = join(home, 'crew');
    mkdirSync(join(crew, 'agents', 'herald'), { recursive: true });
    mkdirSync(join(crew, 'doctrine'), { recursive: true });
    const profile = join(crew, 'agents', 'herald', 'PROFILE.md');
    const doctrine = join(crew, 'doctrine', 'leadership.md');
    const chapter = join(crew, 'doctrine', 'agent-context.md');
    writeFileSync(profile, 'When you start, load `doctrine/leadership.md` and the chapters it lists.\n');
    writeFileSync(doctrine, '# Leadership\n\n## Chapters\n\n- [agent-context.md](agent-context.md) — sizing.\n');
    writeFileSync(chapter, '# Agent context\n\nThe cap is a ceiling.\n');

    const result = rev(home, [
      'session-spec', 'herald', '--tier', 'high', '--session', 'meeting:t10',
      '--cwd', '/tmp', '--constitution', profile,
    ]);

    expect(result.status, result.stderr).toBe(0);
    const spec = JSON.parse(result.stdout);
    expect(spec.skills).toEqual([doctrine, chapter]);
    // The bytes, not the paths: the consumer composes `system_prompt`, and a
    // named-but-absent body is the whole shape of H-3896.
    expect(spec.system_prompt).toContain('The cap is a ceiling.');
  });

  // And it is still a gate: a body nothing can deliver stops the spec, with a
  // message that names what is fixable from this route.
  it('refuses a loopless seat whose required instruction nothing provides', () => {
    const { home } = seatRoster();
    const profile = join(home, 'ghost-profile.md');
    writeFileSync(profile, 'When you start, load `doctrine/ghost.md`.\n');

    const result = rev(home, [
      'session-spec', 'herald', '--tier', 'high', '--session', 'meeting:t11',
      '--cwd', '/tmp', '--constitution', profile,
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no file answers to it');
    expect(result.stderr).not.toContain('[loops.herald]');
    expect(result.stdout).toBe('');
  });

  it('refuses a seat with no loop and no cwd/constitution, naming both', () => {
    const { home } = seatRoster();
    const result = rev(home, ['session-spec', 'herald', '--tier', 'high', '--session', 'meeting:t9']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--cwd and --constitution');
  });

  // Same fail-closed rule runSession applies: never describe a session that
  // would start half-instructed.
  it('refuses an empty constitution', () => {
    const { home } = seatRoster();
    const empty = join(home, 'empty.md');
    writeFileSync(empty, '');
    const result = rev(home, [
      'session-spec', 'herald', '--tier', 'high', '--session', 'meeting:t9', '--cwd', '/tmp', '--constitution', empty,
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('constitution missing or empty');
  });
});

// H-2473: every command says which installation it is about, and a mutation
// refuses rather than redirects when the target it was given disagrees with
// the one the environment resolves. These build an environment rather than a
// command line, because the environment is where the target has always come
// from. The two-install proof that watches the OTHER installation's files stay
// byte-identical is H-2475's, against the installation-side tooling
describe('installation target (H-2473)', () => {
  function install(label = 'dev.rev.a'): { home: string; account: string; label: string } {
    const account = mkdtempSync(join(tmpdir(), 'rev-install-'));
    const home = join(account, '.rev');
    mkdirSync(home);
    writeFileSync(join(home, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[loops.alpha]
workstream = "test"
cwd = "/tmp"
runtime = "mock"
`);
    return { home, account, label };
  }

  // $HOME is where the service definition file lives, so it is redirected;
  // nothing is inherited from the fleet running this suite.
  function run(i: { home: string; account: string; label?: string }, args: string[]) {
    const env = { ...process.env, HOME: i.account, REV_HOME: i.home, REV_LABEL: i.label };
    if (!i.label) delete env.REV_LABEL;
    return spawnSync(process.execPath, ['--import', 'tsx/esm', REV_CLI, ...args], { cwd: ROOT, encoding: 'utf8', env });
  }

  /** A definition on disk for `label`, installed for some OTHER Rev home. */
  function foreignService(i: { account: string; label: string }, owner: string): void {
    const dir = join(i.account, 'Library', 'LaunchAgents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${i.label}.plist`), `<key>REV_HOME</key><string>${owner}</string>`);
  }

  const stopped = (i: { home: string }) => existsSync(join(i.home, 'state', 'alpha', 'STOP'));

  it('names the installation a read surface read, with no flag and nothing set', () => {
    const i = install();
    const result = run({ ...i, label: undefined }, ['status']);

    expect(result.status, result.stderr).toBe(0);
    // Derived, because a home outside the account's own home is not covered by
    // the suffixed-home convention: readable part plus a digest of the path.
    expect(result.stdout.split('\n')[0]).toMatch(/^installation: dev\.rev\..+\.[0-9a-f]{8} \(/);
    expect(result.stdout).toContain(i.home);
  });

  it.each(['label', 'home'])('accepts --installation naming this installation by %s, and writes', (spelling) => {
    const i = install();
    const result = run(i, ['stop', 'alpha', '--installation', spelling === 'label' ? i.label : i.home]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`installation: dev.rev.a (${i.home})`);
    expect(stopped(i)).toBe(true);
  });

  it('refuses a mutation aimed at another installation, before writing, naming both', () => {
    const i = install();
    const result = run(i, ['stop', 'alpha', '--installation', 'dev.rev.b']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('dev.rev.b');
    expect(result.stderr).toContain('dev.rev.a');
    expect(result.stderr).toContain(i.home);
    expect(stopped(i)).toBe(false);
  });

  it('refuses --installation with no value rather than guessing', () => {
    const i = install();
    const result = run(i, ['stop', 'alpha', '--installation']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--installation was given no value');
    expect(stopped(i)).toBe(false);
  });

  // The inherited case, which needs no flag to go wrong: every session Rev
  // spawns carries the supervisor's REV_LABEL, so a command run with another
  // REV_HOME is named by one installation and aimed at another.
  it('refuses a mutation whose inherited label belongs to another installation', () => {
    const i = install();
    foreignService(i, '/tmp/other/.rev');
    const result = run(i, ['stop', 'alpha']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('/tmp/other/.rev');
    expect(result.stderr).toContain(i.home);
    expect(stopped(i)).toBe(false);
  });

  // Reads stay safe from any context (the watch officer uses them): a read
  // under that conflict still reads, and says the name cannot be trusted.
  it('lets a read through under the same conflict, saying the target is unclear', () => {
    const i = install();
    foreignService(i, '/tmp/other/.rev');
    const result = run(i, ['status']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('installation: UNCLEAR');
    expect(result.stdout).toContain('/tmp/other/.rev');
  });

  // H-2526. The assertion used to be an argument only the writing surfaces
  // passed, so every one of these took a wrong name and exited 0 — the exact
  // surface a consumer scripts the check ON. `usage` and `routing` were not in
  // the original report; they had the same hole, which is why the gate is now
  // at the door rather than per handler.
  it.each([['status'], ['service', 'status'], ['release', 'status'], ['usage'], ['routing']])(
    'refuses a read aimed at another installation: %s',
    (...command) => {
      const i = install();
      const result = run(i, [...command, '--installation', 'dev.rev.b']);

      expect(result.status, result.stdout).toBe(1);
      expect(result.stderr).toContain('dev.rev.b');
      expect(result.stderr).toContain('dev.rev.a');
      expect(result.stderr).toContain(i.home);
      // Not the normal output with a refusal bolted on: the read never ran.
      expect(result.stdout).toBe('');
    },
  );

  // The joined spelling, which Helmo and the roadmap both take. Rev matched
  // only `--installation`, so `--installation=x` fell through as a positional
  // and `stop` — which reads rest[0] and ignores the rest — wrote anyway. A
  // silently discarded assertion is worse than a rejected one (H-2526).
  it('takes --installation=<value>, and still refuses the wrong one', () => {
    const i = install();
    const refused = run(i, ['stop', 'alpha', '--installation=dev.rev.b']);

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('--installation named \'dev.rev.b\'');
    expect(stopped(i)).toBe(false);

    const accepted = run(i, ['stop', 'alpha', '--installation=dev.rev.a']);
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(stopped(i)).toBe(true);
  });

  it('leaves a command’s own positional arguments alone wherever the flag sits', () => {
    const i = install();
    const result = run(i, ['pace', 'alpha', '--installation', 'dev.rev.a', '0.5']);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(i.home, 'state', 'alpha', 'PACE'), 'utf8')).toContain('0.5');
  });
});

// The CLI half of R-55's per-invocation trace (H-3724). The module's own
// acceptance is in context-trace.test.ts; what is only observable here is the
// exit code, the refusals, and that the verb is reachable at all — the gap
// H-3641's findings left in `startup-context`, where four behaviour changes
// shipped with nothing at this level that would have caught a regression.
describe('context-trace (R-55 H-3724)', () => {
  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'rev-trace-cli-'));
    writeFileSync(join(dir, 'PROFILE.md'), '---\ncap_tokens: 500\n---\nthe seat itself\n');
    writeFileSync(join(dir, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[loops.alpha]
workstream = "test"
cwd = "/tmp"
provider = "claude"
model = "claude-opus-5"
constitution = "${join(dir, 'PROFILE.md')}"
`);
    return dir;
  }

  const record = (dir: string, entries: unknown[]): string => {
    const path = join(dir, 'record.jsonl');
    writeFileSync(path, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return path;
  };

  it('prints a trace for a record and exits 0 when every category is readable', () => {
    const dir = home();
    const path = record(dir, [
      {
        type: 'api-request-shape', sessionId: 'aaaaaaaa-1111-2222-3333-444444444444', shapeHash: 's0',
        version: '2.1.300', shape: { system: [{ type: 'text', text: 'host block' }], tools: [{ name: 'Bash' }] },
      },
      { type: 'api-request-blob', sessionId: 'aaaaaaaa-1111-2222-3333-444444444444', hash: 'm0', message: { role: 'user', content: [] } },
      {
        type: 'api-request', sessionId: 'aaaaaaaa-1111-2222-3333-444444444444', id: 'r0', shapeHash: 's0',
        version: '2.1.300', keep: 0, tail: ['m0'], params: { model: 'claude-opus-5' },
      },
    ]);
    const result = rev(dir, ['context-trace', '--record', path]);

    expect(result.status, result.stderr).toBe(0);
    const trace = JSON.parse(result.stdout) as { harness: string; coverage: { category: string; state: string }[] };
    expect(trace.harness).toBe('claude');
    expect(trace.coverage.some((c) => c.state === 'unavailable')).toBe(false);
  });

  // A category nothing could be said about is the finding this command exists
  // for, so whatever runs it on a timer learns that from the status.
  it('exits 1 when a required category is unavailable', () => {
    const dir = home();
    const path = record(dir, [
      { type: 'user', sessionId: 'aaaaaaaa-1111-2222-3333-444444444444', message: { role: 'user', content: 'hello' } },
    ]);
    const result = rev(dir, ['context-trace', '--record', path]);

    expect(result.status).toBe(1);
    const trace = JSON.parse(result.stdout) as { coverage: { category: string; state: string }[] };
    expect(trace.coverage.filter((c) => c.state === 'unavailable').map((c) => c.category))
      .toEqual(['invocations', 'instructions', 'tools', 'additions']);
  });

  it('exits 1 on a record it cannot attribute to a harness, rather than reading it as one', () => {
    const dir = home();
    const result = rev(dir, ['context-trace', '--record', record(dir, [{ type: 'something-else' }])]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('harness that wrote it is unknown');
  });

  it('says a seat with no settled launch has no trace instead of reading the wrong session', () => {
    const result = rev(home(), ['context-trace', 'alpha']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('No settled launch for alpha');
  });

  // A seat on a provider rotation settles runs on both, so the newest settled
  // launch is only ever one of them. --launch reads the named launch's own
  // journal entry; comparing it against the newest made the other provider's
  // run untraceable by seat, which is the ordinary ask.
  // The bare form spans every runtime the seat can launch under. Taking the
  // primary's providers alone returned the other route's older run while the
  // newest one went unmentioned — the same correction the coverage inventory
  // needed (CONTEXT-COVERAGE.md, correction 1).
  it('resolves the newest settled launch across both routes of a rotation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rev-trace-rot-'));
    writeFileSync(join(dir, 'PROFILE.md'), '---\ncap_tokens: 500\n---\nthe seat itself\n');
    writeFileSync(join(dir, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[providers.claude.models]
frontier = "claude-opus-5"

[providers.codex.models]
frontier = "gpt-6"

[loops.alpha]
workstream = "test"
cwd = "/tmp"
provider = "claude"
tier = "frontier"
rotation = ["claude", "codex"]
constitution = "${join(dir, 'PROFILE.md')}"
`);
    const launches = join(dir, 'state', 'alpha', 'launches');
    mkdirSync(launches, { recursive: true });
    const settle = (id: string, provider: string, endedAt: string, sessionId: string) => {
      const entry = {
        format: 1, phase: 'complete', launch_id: id, intent_at: endedAt,
        session: {
          provider, model: 'm', provider_session_id: sessionId,
          provider_session_id_state: 'observed', started_at: endedAt, ended_at: endedAt, outcome: 'ok',
        },
      };
      writeFileSync(join(launches, `${createHash('sha256').update(id).digest('hex')}.json`), JSON.stringify(entry));
    };
    // The claude run is older; the codex run is the newest and sits on the
    // route the primary's provider list does not name.
    settle('rev:alpha:1:1:1', 'claude', '2026-10-28T00:00:00.000Z', 'aaaaaaaa-1111-2222-3333-444444444444');
    settle('rev:alpha:1:2:2', 'codex', '2026-10-29T00:00:00.000Z', 'bbbbbbbb-1111-2222-3333-444444444444');

    const result = rev(dir, ['context-trace', 'alpha']);

    // Neither host record exists here, so the trace stops at locating it —
    // and the message names which session it resolved, which is the assertion.
    expect(result.stderr).toContain('bbbbbbbb-1111-2222-3333-444444444444');
    expect(result.stderr).not.toContain('aaaaaaaa-1111-2222-3333-444444444444');
  });

  it('resolves the launch it is given rather than only the newest', () => {
    const dir = home();
    const result = rev(dir, ['context-trace', 'alpha', '--launch', 'rev:alpha:1:1:1']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No launch rev:alpha:1:1:1 in alpha's journal");
    expect(result.stderr).not.toContain('No settled launch');
  });

  it('refuses an unknown seat and prints its usage with no arguments', () => {
    const dir = home();
    expect(rev(dir, ['context-trace', 'nobody']).stderr).toContain("Unknown loop 'nobody'");
    expect(rev(dir, ['context-trace']).stderr).toContain('usage: rev context-trace');
  });

  // The three operator questions (requirement 6). Their own acceptance is in
  // context-query.test.ts; what is only observable here is that each flag
  // reaches its renderer rather than falling through to the whole-record
  // reading, which is what a JSON dump of a 30MB record would be.
  const session = 'aaaaaaaa-1111-2222-3333-444444444444';
  const queryable = (dir: string): string => record(dir, [
    {
      type: 'api-request-shape', sessionId: session, shapeHash: 's0', version: '2.1.300',
      timestamp: '2026-10-29T08:00:00.000Z',
      shape: { system: [{ type: 'text', text: 'the host instructions' }], tools: [{ name: 'Bash' }] },
    },
    { type: 'api-request-blob', sessionId: session, hash: 'm0', message: { role: 'user', content: [{ type: 'text', text: 'the iteration prompt' }] } },
    {
      type: 'api-request', sessionId: session, id: 'r0', shapeHash: 's0', version: '2.1.300',
      timestamp: '2026-10-29T08:00:01.000Z', keep: 0, tail: ['m0'], params: { model: 'claude-opus-5' },
    },
  ]);

  it('reads one call context as a view an operator can read, not as the record', () => {
    const dir = home();
    const result = rev(dir, ['context-trace', '--record', queryable(dir), '--at', '0']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('context of call 0 of 1');
    expect(result.stdout).toContain('the host instructions');
    expect(result.stdout).toContain('the iteration prompt');
    expect(result.stdout).not.toContain('"coverage"');
  });

  it('renders the timeline and the find, and hands over the structure when asked', () => {
    const dir = home();
    const path = queryable(dir);

    expect(rev(dir, ['context-trace', '--record', path, '--changes']).stdout).toContain('context evolution');
    expect(rev(dir, ['context-trace', '--record', path, '--find', 'iteration']).stdout).toContain('1 hit');
    const asJson = rev(dir, ['context-trace', '--record', path, '--at', '0', '--json']);
    expect((JSON.parse(asJson.stdout) as { parts: { origin: string }[] }).parts[0]!.origin).toBe('retained');
  });

  // What ward measured on this surface (H-3750, finding 1): the stdout of
  // --at --full, --find and --changes each carried the record's raw ESC bytes
  // straight to the terminal, and only --json was clean. A record holds
  // whatever a session's tool results held, so the bytes are a fetched page's
  // to choose.
  it('sends no raw control byte of the record to the terminal, in any text mode', () => {
    const dir = home();
    const path = record(dir, [
      {
        type: 'api-request-shape', sessionId: session, shapeHash: 's0', version: '2.1.300',
        timestamp: '2026-10-29T08:00:00.000Z',
        shape: { system: [{ type: 'text', text: 'the host instructions' }], tools: [{ name: 'Bash' }] },
      },
      {
        type: 'api-request-blob', sessionId: session, hash: 'm0',
        message: { role: 'user', content: [{ type: 'text', text: 'the page said \u001b]0;owned\u0007\u001b[2J and nothing else' }] },
      },
      {
        type: 'api-request', sessionId: session, id: 'r0', shapeHash: 's0', version: '2.1.300',
        timestamp: '2026-10-29T08:00:01.000Z', keep: 0, tail: ['m0'], params: { model: 'claude-opus-5' },
      },
    ]);

    for (const flags of [['--at', '0', '--full'], ['--find', 'the page said'], ['--changes']]) {
      const result = rev(dir, ['context-trace', '--record', path, ...flags]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout, flags.join(' ')).not.toMatch(/[\u001b\u0007]/);
      expect(result.stdout, flags.join(' ')).toContain('\\u001b]0;owned\\u0007');
    }
    // The structure still carries the record's own bytes: JSON escapes them,
    // and a consumer reading what was supplied needs them.
    const asJson = rev(dir, ['context-trace', '--record', path, '--at', '0', '--full', '--json']);
    expect(asJson.stdout).not.toMatch(/[\u001b\u0007]/);
    expect((JSON.parse(asJson.stdout) as { parts: { text: string }[] }).parts[0]!.text).toContain('\u001b]0;owned');
  });

  it('refuses two questions at once rather than answering one of them', () => {
    const dir = home();
    const result = rev(dir, ['context-trace', '--record', queryable(dir), '--at', '0', '--changes']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('one question at a time');
  });

  it('refuses a call the session never made, and still exits non-zero', () => {
    const dir = home();
    const result = rev(dir, ['context-trace', '--record', queryable(dir), '--at', '7']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('1 model calls, numbered 0 to 0');
  });
});

// Named-summon association (R-55 H-3724 requirement 6). Its acceptance is in
// summon-trace.test.ts; what is only observable here is that the command
// reaches the scan with the roster the installation actually has, and that it
// refuses a window or a limit it cannot act on rather than scanning on a
// value it silently replaced.
describe('summons (R-55 H-3724)', () => {
  function summonHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'rev-summons-cli-'));
    const crew = join(dir, 'crew');
    mkdirSync(join(crew, '.git'), { recursive: true });
    mkdirSync(join(crew, 'agents', 'alpha'), { recursive: true });
    writeFileSync(join(crew, 'agents', 'alpha', 'PROFILE.md'), '# alpha\n\nPROFILE.md (alpha) — the canary.\n');
    writeFileSync(join(dir, 'roster.toml'), `[global]
helmo_cli = "/tmp/helmo-cli.js"
helmo_mcp_server = "/tmp/helmo-server.js"

[loops.alpha]
workstream = "test"
cwd = "${join(crew, 'agents', 'alpha')}"
runtime = "mock"
constitution = "${join(crew, 'agents', 'alpha', 'PROFILE.md')}"
`);
    return dir;
  }

  it('scans the seats\' own records and states what it cannot see', () => {
    const dir = summonHome();
    const claude = mkdtempSync(join(tmpdir(), 'rev-summons-claude-'));
    const result = spawnSync('npx', ['tsx', REV_CLI, 'summons'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, REV_HOME: dir, CLAUDE_CONFIG_DIR: claude },
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('NAMED SUMMONS — 0 sittings');
    // A nil answer that does not say what it searched reads as an absence.
    expect(result.stdout).toContain('remotely hosted summon');
  });

  it('refuses a window it cannot parse and a limit it cannot count', () => {
    const dir = summonHome();
    expect(rev(dir, ['summons', '--since', 'last tuesday']).stderr).toContain('--since takes a date');
    expect(rev(dir, ['summons', '--limit', 'lots']).stderr).toContain('--limit takes a count');
    expect(rev(dir, ['summons', '--since', 'last tuesday']).status).toBe(1);
  });
});
