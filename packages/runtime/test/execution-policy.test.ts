// The execution-policy half of R-57, authorship axis: who a commit made by a
// seat's session is attributed to, and — just as load-bearing — when the
// records cannot say.
//
// Every case here is a way this could claim more than it knows, or enforce
// something nobody intended. The ones aimed at: an identity invented for a cwd
// where git resolves none; a repo-local override hidden inside an effective
// value; a seat's own runtime address sitting in the AUTHOR field and reading
// as a normal resolution; a cwd that is not a repository reading the same as
// one with no identity configured; the spelled cwd being read instead of the
// one the seat really writes to; a half-pin that reads on the surface as
// enforcement; and — the one the incident actually turned on — the pin not
// actually defeating `git -c user.name=`.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXECUTION_POLICY_VERSION,
  authorshipEnv,
  authorshipPolicy,
  gitConfigReader,
  type GitConfigReader,
} from '../src/execution-policy.js';
import { sessionEnvOverrides } from '../src/shim.js';
import type { LoopConfig } from '../src/types.js';

function loop(cwd: string, name = 'mason'): LoopConfig {
  return {
    name, seat: name, peer_sessions: [`rev:${name}`], workstream: 'sample-work', cwd,
    runtime: 'claude', model: 'claude-opus-5', constitution: join(cwd, 'PROFILE.md'),
    version: '0.7', pace: 1, idle_floor_s: 0, choices: [], fallbacks: [],
  };
}

/** A stated configuration: the `--show-origin` lines git would print. `null`
 *  for a cwd git could not answer at.
 *
 *  Keys are realpath'd, because the resolver asks at the directory the seat
 *  really writes to and macOS answers `/private/var/...` for a `/var/...`
 *  temp directory. A tree keyed on the spelling reports `unresolvable` for
 *  every case — which is how this helper was written first, and the six reds
 *  it produced are the same mistake the resolver exists to prevent. */
function reader(tree: Record<string, { name?: string[]; email?: string[] } | null>): GitConfigReader {
  const real = new Map(Object.entries(tree).map(([k, v]) => [realpathSync(k), v]));
  return (cwd) => {
    if (!real.has(cwd)) return null;
    const entry = real.get(cwd)!;
    return entry === null ? null : { name: entry.name ?? [], email: entry.email ?? [] };
  };
}

// A real directory is needed for every case, because writableDestination
// resolves symlinks on the filesystem rather than taking the spelling.
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'exec-policy-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('the identity a commit from a seat would carry', () => {
  it('pins the machine\'s own identity when git resolves one', () => {
    const cwd = join(root, 'seat');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(cwd, '.git'));
    const p = authorshipPolicy(loop(cwd), reader({
      [cwd]: { name: ['file:/home/a/.gitconfig\tOperator Example'], email: ['file:/home/a/.gitconfig\toperator@example.test'] },
    }));
    expect(p.author.name).toMatchObject({ value: 'Operator Example', state: 'resolved' });
    expect(p.author.email).toMatchObject({ value: 'operator@example.test', state: 'resolved' });
    expect(p.author.enforced).toBe(true);
    expect(p.unknown).toBeNull();
    // Committer stays the seat whatever the author resolves to: the two
    // answer different questions and a reading that merged them would make
    // `git log --committer=mason` stop answering.
    expect(p.committer).toEqual({ name: 'mason', email: 'mason@crew.local', enforced: true });
    expect(authorshipEnv(p)).toEqual({
      GIT_AUTHOR_NAME: 'Operator Example',
      GIT_AUTHOR_EMAIL: 'operator@example.test',
      GIT_COMMITTER_NAME: 'mason',
      GIT_COMMITTER_EMAIL: 'mason@crew.local',
    });
    expect(p.derivation).toBe(EXECUTION_POLICY_VERSION);
  });

  it('invents nothing where git resolves no identity, and says which half is missing', () => {
    const cwd = join(root, 'seat');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(cwd, '.git'));
    const p = authorshipPolicy(loop(cwd), reader({ [cwd]: { name: [], email: [] } }));
    expect(p.author.name.state).toBe('unset');
    expect(p.author.enforced).toBe(false);
    expect(p.unknown).toContain('user.name');
    // The env can pin the committer without inventing either author field.
    expect(Object.keys(authorshipEnv(p)).sort()).toEqual(['GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_NAME']);
  });

  it('refuses the half-pin: a resolved name with no email is not enforcement', () => {
    const cwd = join(root, 'seat');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(cwd, '.git'));
    const p = authorshipPolicy(loop(cwd), reader({
      [cwd]: { name: ['file:/home/a/.gitconfig\tOperator Example'], email: [] },
    }));
    expect(p.author.name.state).toBe('resolved');
    expect(p.author.email.state).toBe('unset');
    expect(p.author.enforced).toBe(false);
    expect(p.unknown).toContain('user.email');
    expect(authorshipEnv(p)['GIT_AUTHOR_NAME']).toBeUndefined();
  });

  it('keeps every origin, so a repo-local override is visible rather than folded into the value', () => {
    const cwd = join(root, 'seat');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(cwd, '.git'));
    const p = authorshipPolicy(loop(cwd), reader({
      [cwd]: {
        name: ['file:/home/a/.gitconfig\tOperator Example', 'file:.git/config\tO. Example'],
        email: ['file:/home/a/.gitconfig\toperator@example.test'],
      },
    }));
    // git's answer is the last one, and both readings survive.
    expect(p.author.name.value).toBe('O. Example');
    expect(p.author.name.state).toBe('overridden');
    expect(p.author.name.origins).toEqual(['file:/home/a/.gitconfig', 'file:.git/config']);
    // Still pinned: the pin's job is to stop the session displacing what the
    // machine says, not to correct the machine.
    expect(p.author.enforced).toBe(true);
  });

  it('names a seat address in the AUTHOR field for what it is', () => {
    const cwd = join(root, 'seat');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(cwd, '.git'));
    const p = authorshipPolicy(loop(cwd), reader({
      [cwd]: { name: ['file:.git/config\tmason'], email: ['file:.git/config\tmason@crew.local'] },
    }));
    // The author override is in config rather than on the command line,
    // and it must not read as a normal resolution just because one file sets it.
    expect(p.author.email.state).toBe('seat_identity');
    expect(p.author.name.state).toBe('resolved');
  });

  it('reports a cwd outside any repository without calling the policy unknown', () => {
    const cwd = join(root, 'loose');
    mkdirSync(cwd, { recursive: true });
    // git still resolves the machine's identity outside a repository, and a
    // session that commits elsewhere carries it. `git_dir: null` is the fact
    // worth reporting; treating it as an authorship unknown would put an
    // alert on a seat whose policy is in force.
    const p = authorshipPolicy(loop(cwd), reader({
      [cwd]: { name: ['file:/home/a/.gitconfig\tOperator Example'], email: ['file:/home/a/.gitconfig\toperator@example.test'] },
    }));
    expect(p.git_dir).toBeNull();
    expect(p.author.enforced).toBe(true);
    expect(p.unknown).toBeNull();
  });

  it('separates a configuration git cannot read from one with no identity set', () => {
    const cwd = join(root, 'loose2');
    mkdirSync(cwd, { recursive: true });
    const unreadable = authorshipPolicy(loop(cwd), reader({ [cwd]: null }));
    expect(unreadable.author.name.state).toBe('unresolvable');
    expect(unreadable.author.enforced).toBe(false);
    expect(unreadable.unknown).toContain('could not read a configuration');
    const empty = authorshipPolicy(loop(cwd), reader({ [cwd]: { name: [], email: [] } }));
    expect(empty.author.name.state).toBe('unset');
    expect(empty.unknown).toContain('resolves no user.name');
  });

  it('reads the directory the seat really writes to, not the one the roster spells', () => {
    const real = join(root, 'checkout', 'agents', 'mason');
    mkdirSync(real, { recursive: true });
    mkdirSync(join(root, 'checkout', '.git'));
    const spelled = join(root, 'alias');
    symlinkSync(join(root, 'checkout'), spelled);
    const cwd = join(spelled, 'agents', 'mason');
    // Only the real path is configured. A resolver that asked the spelled one
    // would find nothing and report the wrong repository's answer.
    const p = authorshipPolicy(loop(cwd), reader({
      [real]: { name: ['file:.git/config\tOperator Example'], email: ['file:.git/config\toperator@example.test'] },
    }));
    expect(p.cwd).toBe(cwd);
    expect(p.real).toBe(realpathSync(real));
    expect(p.author.enforced).toBe(true);
  });
});

describe('the launcher environment', () => {
  it('carries the author pin into every session env, beside the committer pin', () => {
    const cwd = join(root, 'seat');
    mkdirSync(cwd, { recursive: true });
    // A real repo makes Git read this fixture instead of the runner's global config.
    const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
    git('init', '-q');
    git('config', '--local', 'user.name', 'Operator Example');
    git('config', '--local', 'user.email', 'operator@example.test');
    const env = sessionEnvOverrides(loop(cwd));
    expect(env['GIT_COMMITTER_NAME']).toBe('mason');
    expect(env['GIT_AUTHOR_NAME']).toBe('Operator Example');
    expect(env['GIT_AUTHOR_EMAIL']).toBe('operator@example.test');
    // The rest of the contract this function has always carried.
    expect(env['REV_LOOP']).toBe('mason');
  });
});

// The mechanism, against real git rather than a stated configuration. This is
// the case the incident turned on: the memory file telling sessions not to
// write `-c user.name=` existed for six weeks and the violation rate went UP,
// so what matters is not that the rule is written down but that the command
// no longer does anything.
describe('against real git', () => {
  // Every commit below states the identity it is about, and the runner's own
  // is stripped first. From release 2026.11-5 every Rev session is launched
  // WITH the pin — this suite's own launcher sets GIT_AUTHOR_* — and an
  // inherited GIT_AUTHOR_* outranks `git -c user.name=` exactly as the pin
  // does. So a case that let the environment supply the field under test
  // became a case about who ran it: `is the state before the pin` read red
  // inside the fleet and green in CI, which carries no pin, and `defeats that
  // exact command once the author is pinned` stayed GREEN with the pin
  // removed, because the runner's own author was doing its work.
  function withoutRunnerIdentity(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete env[k];
    return env;
  }

  function repo(name = 'repo'): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const run = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
    run('init', '-q');
    run('config', 'user.name', 'Operator Example');
    run('config', 'user.email', 'operator@example.test');
    run('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    run('add', 'a.txt');
    return dir;
  }

  function commit(dir: string, env: Record<string, string>, extra: string[]): { author: string; committer: string } {
    execFileSync('git', ['-C', dir, ...extra, 'commit', '-q', '-m', 'subject'], {
      stdio: 'ignore',
      env: { ...withoutRunnerIdentity(), ...env, GIT_CONFIG_NOSYSTEM: '1' },
    });
    const out = execFileSync('git', ['-C', dir, 'log', '-1', '--format=%an <%ae>%n%cn <%ce>'], { encoding: 'utf8' });
    const [author, committer] = out.trim().split('\n');
    return { author: author!, committer: committer! };
  }

  it('reads the real configuration through the real reader', () => {
    const dir = repo();
    const p = authorshipPolicy(loop(dir), gitConfigReader());
    expect(p.author.name.value).toBe('Operator Example');
    expect(p.author.email.value).toBe('operator@example.test');
    expect(p.git_dir).not.toBeNull();
    expect(p.author.enforced).toBe(true);
  });

  it('is the state before the pin: `-c user.name=` silently replaces the author', () => {
    const dir = repo();
    const before = commit(dir, {
      GIT_COMMITTER_NAME: 'mason', GIT_COMMITTER_EMAIL: 'mason@crew.local',
    }, ['-c', 'user.name=mason', '-c', 'user.email=mason@crew.local']);
    // The committer line still reads correctly, which is why 70 of these went
    // unremarked: `git log --committer=mason` — the query AGENTS.md names as
    // the audit — answers exactly right.
    expect(before.committer).toBe('mason <mason@crew.local>');
    expect(before.author).toBe('mason <mason@crew.local>');
  });

  it('defeats that exact command once the author is pinned', () => {
    const dir = repo();
    const env = authorshipEnv(authorshipPolicy(loop(dir), gitConfigReader()));
    const after = commit(dir, env, ['-c', 'user.name=mason', '-c', 'user.email=mason@crew.local']);
    expect(after.author).toBe('Operator Example <operator@example.test>');
    expect(after.committer).toBe('mason <mason@crew.local>');
  });

  it('still lets an explicit --author through, because `am` and `cherry-pick` need it', () => {
    const dir = repo();
    const env = authorshipEnv(authorshipPolicy(loop(dir), gitConfigReader()));
    const after = commit(dir, env, []);
    expect(after.author).toBe('Operator Example <operator@example.test>');
    const dir2 = repo('repo2');
    const explicit = commit(dir2, env, ['-c', 'x.y=z']);
    expect(explicit.author).toBe('Operator Example <operator@example.test>');
    // The --author form: a contributor's own authorship must survive a replay,
    // which is why the pin is paired with an audit over the resulting field
    // rather than relied on alone.
    const dir3 = repo('repo3');
    execFileSync('git', ['-C', dir3, 'commit', '-q', '-m', 's', '--author', 'Outside Person <outside@example.com>'], {
      stdio: 'ignore',
      env: { ...withoutRunnerIdentity(), ...env, GIT_CONFIG_NOSYSTEM: '1' },
    });
    const out = execFileSync('git', ['-C', dir3, 'log', '-1', '--format=%an <%ae>%n%cn <%ce>'], { encoding: 'utf8' });
    expect(out.trim().split('\n')[0]).toBe('Outside Person <outside@example.com>');
    expect(out.trim().split('\n')[1]).toBe('mason <mason@crew.local>');
  });

  it('reports `unset` and not `unresolvable` for a real repository with no identity, off git\'s own exit status', () => {
    const dir = join(root, 'bare-ident');
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
    // GIT_CONFIG_GLOBAL at a path with no file is how a machine with an
    // identity states one without: the repository is real, the setting is not.
    const read: GitConfigReader = (cwd) => {
      const prev = process.env['GIT_CONFIG_GLOBAL'];
      process.env['GIT_CONFIG_GLOBAL'] = join(root, 'no-such-gitconfig');
      process.env['GIT_CONFIG_NOSYSTEM'] = '1';
      try { return gitConfigReader()(cwd); } finally {
        if (prev === undefined) delete process.env['GIT_CONFIG_GLOBAL']; else process.env['GIT_CONFIG_GLOBAL'] = prev;
        delete process.env['GIT_CONFIG_NOSYSTEM'];
      }
    };
    const p = authorshipPolicy(loop(dir), read);
    expect(p.git_dir).not.toBeNull();
    expect(p.author.name.state).toBe('unset');
    expect(p.author.enforced).toBe(false);
  });

  it('calls a .git git cannot read `unresolvable`, off the real exit status', () => {
    const dir = join(root, 'pseudo');
    mkdirSync(dir, { recursive: true });
    // The shape a fixture tree uses to stop an instruction walk: a `.git` file
    // that is not a gitfile. git exits 128 here and 1 for a configuration with
    // no match, which is the whole reason the reader reads the status.
    writeFileSync(join(dir, '.git'), 'a repository boundary, not a repository\n');
    const p = authorshipPolicy(loop(dir), gitConfigReader());
    expect(p.author.name.state).toBe('unresolvable');
    expect(p.author.enforced).toBe(false);
    expect(p.unknown).toContain('could not read a configuration');
  });

  it('memoizes one directory to one spawn, because the Team surface polls', () => {
    const dir = repo();
    let spawns = 0;
    const counting: GitConfigReader = gitConfigReader();
    const wrapped: GitConfigReader = (cwd) => { spawns += 1; return counting(cwd); };
    // Ten seats in one repository: the cache is inside gitConfigReader, so the
    // wrapper counts calls and the inner reader counts spawns. Proving the
    // cache means proving the SECOND call does not reach git, which is read
    // off a changed configuration the cache must not see.
    const first = authorshipPolicy(loop(dir), counting);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Changed Since'], { stdio: 'ignore' });
    const second = authorshipPolicy(loop(dir), counting);
    expect(first.author.name.value).toBe('Operator Example');
    expect(second.author.name.value).toBe('Operator Example');
    // A fresh reader — the next poll — sees the edit.
    expect(authorshipPolicy(loop(dir), gitConfigReader()).author.name.value).toBe('Changed Since');
    expect(wrapped(dir)).not.toBeNull();
    expect(spawns).toBe(1);
  });
});
