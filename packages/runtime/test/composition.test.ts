// The acceptance for versioned composition (GP H-2520, R-66), over a
// disposable git repository shaped like a team checkout: a shared profile
// other consumers also use, and one consumer's local amendment.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { CompositionRefused, inspect, renderInspection, rollback, sections, upgrade, type Lock } from '../src/composition.js';

let dir: string;
let repo: string;
let lockPath: string;
const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const put = (rel: string, text: string) => { mkdirSync(join(repo, rel, '..'), { recursive: true }); writeFileSync(join(repo, rel), text); };
const commit = (msg: string) => { git('add', '-A'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
const read = (rel: string) => readFileSync(join(repo, rel), 'utf8');

const PROFILE = '---\ncap_tokens: 100\n---\n# Builder\n\nShared role text.\n\n## Home\n\nRead the shared memory.\n\n## Boundaries\n\nNo sovereign writes.\n';
const SILO = '# Harness silo\n\nYou own the fleet.\n';

function lock(extra: Partial<Lock> = {}, overrides?: Lock['layers'][number]['overrides']): Lock {
  return {
    format: 'composition/1', consumer: 'builder', purpose: 'Harness Builder', repo: '../../..', output_dir: 'harness',
    memory: [{ path: 'agents/builder/memory/', owner: 'builder' }],
    layers: [
      { id: 'profile', source: 'agents/builder/PROFILE.md', role: 'constitution', kind: 'upstream', owner: 'operator', reason: 'the shared Builder definition' },
      { id: 'harness', source: 'agents/builder/silos/harness.md', role: 'skill', kind: 'local', owner: 'operator', reason: 'Harness lane amendment', ...(overrides ? { overrides } : {}) },
    ],
    release: null, history: [], ...extra,
  };
}
const refusal = (f: () => unknown): string[] => {
  try { f(); } catch (e) { if (e instanceof CompositionRefused) return e.problems; throw e; }
  throw new Error('expected a refusal');
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rev-compose-'));
  repo = join(dir, 'team');
  mkdirSync(repo, { recursive: true });
  git('init', '-q'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 't');
  put('agents/builder/PROFILE.md', PROFILE);
  put('agents/builder/silos/harness.md', SILO);
  put('agents/builder/composition/harness.lock.json', JSON.stringify(lock(), null, 2));
  commit('start');
  lockPath = join(repo, 'agents/builder/composition/harness.lock.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('composition', () => {
  function crossRepo() {
    const product = join(dir, 'product');
    mkdirSync(join(product, 'docs'), { recursive: true });
    const productGit = (...args: string[]) => execFileSync('git', ['-C', product, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    productGit('init', '-q'); productGit('config', 'user.email', 't@example.invalid'); productGit('config', 'user.name', 't');
    const source = join(product, 'docs/FOUNDATION.md');
    const text = '# Foundation\n\n## Product policy\n\nCanonical product text.\n';
    writeFileSync(source, text);
    productGit('add', '.'); productGit('commit', '-qm', 'product foundation');
    const l = lock({ format: 'composition/2' });
    l.layers.push({ id: 'foundation', repo: relative(join(lockPath, '..'), product), source: 'docs/FOUNDATION.md', role: 'skill', kind: 'upstream', owner: 'operator', reason: 'canonical product policy' });
    put('agents/builder/composition/harness.lock.json', JSON.stringify(l, null, 2));
    commit('cross-repository lock');
    return { product, productGit, source, text };
  }

  it('pins distinct repository HEADs, detects foreign drift and restores exact prior bytes', () => {
    const { product, productGit, source, text } = crossRepo();
    const firstHead = productGit('rev-parse', 'HEAD');
    upgrade(lockPath);
    const first = inspect(lockPath);
    expect(first.state).toBe('current');
    expect(first.layers[2]!.repo).toBe(realpathSync(product));
    expect(first.layers[2]!.pinned!.commit).toBe(firstHead);
    expect(first.layers[0]!.pinned!.commit).toBe(git('rev-parse', 'HEAD'));
    expect(first.layers[2]!.pinned!.repo).toBe('../../../../product');
    expect(renderInspection(first)).toContain(`(in ${realpathSync(product)})`);
    writeFileSync(source, text.replace('Canonical', 'Revised'));
    productGit('add', '.'); productGit('commit', '-qm', 'revise foundation');
    expect(inspect(lockPath).state).toBe('upgrade_available');
    expect(inspect(lockPath).layers[2]!.ahead.join()).toContain('revise foundation');
    expect(upgrade(lockPath).changed.map((c) => c.layer)).toEqual(['foundation']);
    expect(read('agents/builder/composition/harness/foundation.md')).toContain('Revised');
    rollback(lockPath);
    expect(read('agents/builder/composition/harness/foundation.md')).toBe(text);
    expect(read('agents/builder/composition/harness/PROFILE.md')).toBe(PROFILE);
    expect(inspect(lockPath).layers[2]!.pinned!.commit).toBe(firstHead);
  });

  it('refuses dirty and missing foreign sources without changing the lock or any output', () => {
    const { productGit, source, text } = crossRepo();
    upgrade(lockPath);
    const savedLock = readFileSync(lockPath, 'utf8');
    writeFileSync(source, `${text}uncommitted\n`);
    expect(inspect(lockPath).state).toBe('upgrade_available');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('uncommitted changes');
    expect(readFileSync(lockPath, 'utf8')).toBe(savedLock);
    expect(read('agents/builder/composition/harness/foundation.md')).toBe(text);
    productGit('rm', '-f', 'docs/FOUNDATION.md'); productGit('commit', '-qm', 'remove source');
    expect(inspect(lockPath).state).toBe('upgrade_available');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('is missing');
    expect(readFileSync(lockPath, 'utf8')).toBe(savedLock);
    expect(refusal(() => upgrade(lockPath, { to: git('rev-parse', 'HEAD') })).join()).toContain('--to is ambiguous');
  });

  it('checks overrides against the target repository and requires acceptance when it moves', () => {
    const { productGit, source, text } = crossRepo();
    const l = JSON.parse(readFileSync(lockPath, 'utf8')) as Lock;
    l.layers[1]!.overrides = [{ layer: 'foundation', section: '## Product policy', reason: 'test a local amendment' }];
    put('agents/builder/silos/harness.md', `${SILO}\n## Product policy\n\nLocal policy.\n`);
    writeFileSync(lockPath, JSON.stringify(l)); commit('local amendment');
    upgrade(lockPath);
    expect(inspect(lockPath).layers[1]!.overrides[0]!.state).toBe('accepted');
    writeFileSync(source, text.replace('Canonical', 'Revised'));
    productGit('add', '.'); productGit('commit', '-qm', 'revise policy');
    expect(inspect(lockPath).layers[1]!.overrides[0]!.state).toBe('moved');
    expect(refusal(() => upgrade(lockPath)).join()).toContain("--accept 'foundation:## Product policy'");
    upgrade(lockPath, { accept: ['foundation:## Product policy'] });
    expect(inspect(lockPath).layers[1]!.overrides[0]!.state).toBe('accepted');
    expect(read('agents/builder/composition/harness/foundation.md')).not.toContain('Canonical');
    expect(read('agents/builder/composition/harness/harness.md')).toContain('Local policy.');
  });

  it('refuses foreign repositories in legacy locks and binds rollback to recorded repositories', () => {
    crossRepo();
    const l = JSON.parse(readFileSync(lockPath, 'utf8')) as Lock;
    l.format = 'composition/1'; writeFileSync(lockPath, JSON.stringify(l));
    expect(refusal(() => upgrade(lockPath)).join()).toContain('require composition/2');
    l.format = 'composition/2'; writeFileSync(lockPath, JSON.stringify(l));
    upgrade(lockPath);
    // Changing the source repository is not a no-op, even with identical bytes.
    put('docs/FOUNDATION.md', '# Foundation\n\n## Product policy\n\nCanonical product text.\n');
    commit('same source in team');
    const second = JSON.parse(readFileSync(lockPath, 'utf8')) as Lock;
    delete second.layers[2]!.repo;
    writeFileSync(lockPath, JSON.stringify(second));
    expect(inspect(lockPath).state).toBe('broken');
    expect(upgrade(lockPath).release).toBe(2);
    rollback(lockPath);
    expect(inspect(lockPath).state).toBe('broken'); // config still names team; pin names product
    expect(read('agents/builder/composition/harness/foundation.md')).toContain('Canonical');
  });

  it('first release writes pinned files the roster can point at, and inspection explains them', () => {
    const c = upgrade(lockPath, { ticket: 'H-1' });
    expect(c.from).toBeNull();
    expect(read('agents/builder/composition/harness/PROFILE.md')).toBe(PROFILE);
    expect(read('agents/builder/composition/harness/harness.md')).toBe(SILO);
    const roster = { constitution: join(repo, 'agents/builder/composition/harness/PROFILE.md'), skills: [join(repo, 'agents/builder/composition/harness/harness.md')] };
    const r = inspect(lockPath, roster);
    expect(r.state).toBe('current');
    expect(r.roster.delivers).toBe(true);
    expect(r.layers.map((l) => [l.id, l.kind, l.reason, l.pinned?.commit])).toEqual([
      ['profile', 'upstream', 'the shared Builder definition', git('rev-parse', 'HEAD')],
      ['harness', 'local', 'Harness lane amendment', git('rev-parse', 'HEAD')],
    ]);
    const text = renderInspection(r);
    expect(text).toContain('the next session receives this release');
    expect(text).toContain('agents/builder/memory/ — builder');
    // A roster still composing the live sources is reported as not pinned.
    const live = inspect(lockPath, { constitution: join(repo, 'agents/builder/PROFILE.md'), skills: [join(repo, 'agents/builder/silos/harness.md')] });
    expect(live.state).toBe('broken');
    expect(live.findings.join()).toContain('the pin does not reach its sessions');
  });

  it('a changed upstream does not reach the consumer until upgrade, and upgrade keeps the local amendment', () => {
    upgrade(lockPath);
    put('agents/builder/PROFILE.md', PROFILE.replace('Shared role text.', 'Shared role text, revised.'));
    commit('revise shared profile');
    const r = inspect(lockPath);
    expect(r.state).toBe('upgrade_available');
    expect(r.layers[0]!.ahead[0]).toContain('revise shared profile');
    expect(read('agents/builder/composition/harness/PROFILE.md')).toBe(PROFILE);
    const c = upgrade(lockPath);
    expect(c.release).toBe(2);
    expect(c.changed.map((x) => x.layer)).toEqual(['profile']);
    expect(read('agents/builder/composition/harness/PROFILE.md')).toContain('revised');
    expect(read('agents/builder/composition/harness/harness.md')).toBe(SILO);
    expect(upgrade(lockPath).unchanged).toBe(true);
  });

  it('added upstream context arrives on upgrade', () => {
    upgrade(lockPath);
    put('agents/builder/PROFILE.md', `${PROFILE}\n## New rule\n\nAdded upstream.\n`);
    commit('add rule');
    upgrade(lockPath);
    expect(sections(read('agents/builder/composition/harness/PROFILE.md')).has('## New rule')).toBe(true);
  });

  it('rollback restores the previous effective context byte for byte', () => {
    upgrade(lockPath);
    const before = read('agents/builder/composition/harness/PROFILE.md');
    put('agents/builder/PROFILE.md', PROFILE.replace('No sovereign writes.', 'Changed.'));
    commit('change');
    upgrade(lockPath);
    expect(read('agents/builder/composition/harness/PROFILE.md')).not.toBe(before);
    const c = rollback(lockPath);
    expect([c.from, c.release]).toEqual([2, 1]);
    expect(read('agents/builder/composition/harness/PROFILE.md')).toBe(before);
    expect(inspect(lockPath).release!.n).toBe(1);
    expect(refusal(() => rollback(lockPath)).join()).toContain('no previous release');
  });

  it('a local override replaces an upstream section, and an upstream change to it must be accepted by name', () => {
    put('agents/builder/silos/harness.md', `${SILO}\n## Home\n\nRead the harness memory instead.\n`);
    put('agents/builder/composition/harness.lock.json', JSON.stringify(lock({}, [{ layer: 'profile', section: '## Home', reason: 'harness memory is siloed' }]), null, 2));
    commit('override');
    upgrade(lockPath);
    expect(read('agents/builder/composition/harness/PROFILE.md')).not.toContain('Read the shared memory');
    expect(read('agents/builder/composition/harness/PROFILE.md')).toContain('## Boundaries');
    expect(inspect(lockPath).layers[1]!.overrides[0]!.state).toBe('accepted');
    put('agents/builder/PROFILE.md', PROFILE.replace('Read the shared memory.', 'Read the shared memory and the index.'));
    const head = commit('upstream moves Home');
    expect(inspect(lockPath).layers[1]!.overrides[0]!.state).toBe('moved');
    expect(refusal(() => upgrade(lockPath)).join()).toContain("--accept 'profile:## Home'");
    expect(inspect(lockPath).release!.n).toBe(1);
    const c = upgrade(lockPath, { accept: ['profile:## Home'] });
    expect(c.release).toBe(2);
    expect(inspect(lockPath).layers[0]!.pinned!.commit).toBe(head);
  });

  it('refuses missing inputs: a vanished source and a vanished overridden section', () => {
    upgrade(lockPath);
    git('rm', '-q', 'agents/builder/silos/harness.md');
    commit('remove silo');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('harness: agents/builder/silos/harness.md is missing');
    git('revert', '--no-edit', 'HEAD');
    put('agents/builder/composition/harness.lock.json', JSON.stringify(lock({}, [{ layer: 'profile', section: '## Gone', reason: 'x' }]), null, 2));
    commit('override a section that is not there');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('has no such section');
  });

  it('refuses conflicting inputs: an unresolved duplicate section and two layers claiming one override', () => {
    put('agents/builder/silos/harness.md', `${SILO}\n## Boundaries\n\nA second set.\n`);
    commit('duplicate');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('## Boundaries is defined by both profile and harness');
    const l = lock({}, [{ layer: 'profile', section: '## Boundaries', reason: 'a' }]);
    l.layers.push({ id: 'extra', source: 'agents/builder/silos/extra.md', role: 'skill', kind: 'local', owner: 'operator', reason: 'b', overrides: [{ layer: 'profile', section: '## Boundaries', reason: 'b' }] });
    put('agents/builder/silos/extra.md', 'extra\n');
    put('agents/builder/composition/harness.lock.json', JSON.stringify(l, null, 2));
    commit('two claims');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('overridden by both harness and extra');
  });

  it('never overwrites a hand edit or drops uncommitted local text', () => {
    upgrade(lockPath);
    put('agents/builder/silos/harness.md', `${SILO}second\n`);
    commit('second release');
    upgrade(lockPath);
    writeFileSync(join(repo, 'agents/builder/composition/harness/harness.md'), `${SILO}hand edit\n`);
    expect(inspect(lockPath).state).toBe('broken');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('edited by hand');
    expect(refusal(() => rollback(lockPath)).join()).toContain('edited by hand');
    expect(read('agents/builder/composition/harness/harness.md')).toContain('hand edit');
    writeFileSync(join(repo, 'agents/builder/composition/harness/harness.md'), `${SILO}second\n`);
    put('agents/builder/silos/harness.md', `${SILO}not yet committed\n`);
    expect(refusal(() => upgrade(lockPath)).join()).toContain('uncommitted changes');
    expect(inspect(lockPath).findings.join()).toContain('uncommitted changes');
  });

  it('delivers one file at a fixed path, guards it and rolls it back with its layers (GP H-2976)', () => {
    const deliver = { path: '../../../AGENTS.md', front_matter: { cap_tokens: 200, authority: 4 } };
    const legacy = lock({ deliver });
    put('agents/builder/composition/harness.lock.json', JSON.stringify(legacy, null, 2));
    commit('deliver on an old format');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('deliver requires composition/3');
    put('agents/builder/composition/harness.lock.json', JSON.stringify(lock({ format: 'composition/3', deliver }), null, 2));
    put('AGENTS.md', '# the hand-written file this replaces\n');
    commit('deliver');
    const first = upgrade(lockPath, { ticket: 'H-2976' });
    const one = '---\ncap_tokens: 200\nauthority: 4\n---\n\n# Builder\n\nShared role text.\n\n## Home\n\nRead the shared memory.\n\n## Boundaries\n\nNo sovereign writes.\n\n# Harness silo\n\nYou own the fleet.\n';
    expect(read('AGENTS.md')).toBe(one);
    expect(first.delivered!.path).toBe('../../../AGENTS.md');
    // The layer outputs keep their own front matter; only the delivered file drops it.
    expect(read('agents/builder/composition/harness/PROFILE.md')).toBe(PROFILE);
    const r = inspect(lockPath);
    expect(r.state).toBe('current');
    expect(r.delivered!.state).toBe('intact');
    expect(renderInspection(r)).toContain('Delivered file');
    expect(upgrade(lockPath).unchanged).toBe(true);
    // A hand edit to the delivered file is reported and never overwritten.
    writeFileSync(join(repo, 'AGENTS.md'), `${one}hand edit\n`);
    expect(inspect(lockPath).state).toBe('broken');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('edited by hand');
    writeFileSync(join(repo, 'AGENTS.md'), one);
    // A layer change reaches the delivered file only on upgrade, and rollback restores it.
    put('agents/builder/silos/harness.md', SILO.replace('fleet', 'fleet and tooling'));
    commit('silo change');
    expect(read('AGENTS.md')).toBe(one);
    upgrade(lockPath);
    expect(read('AGENTS.md')).toContain('fleet and tooling');
    const back = rollback(lockPath);
    expect([back.from, back.release]).toEqual([2, 1]);
    expect(read('AGENTS.md')).toBe(one);
    expect(inspect(lockPath).state).toBe('upgrade_available');
  });

  it('refuses a delivered path that is also a layer output', () => {
    put('agents/builder/composition/harness.lock.json', JSON.stringify(lock({ format: 'composition/3', deliver: { path: 'harness/PROFILE.md', front_matter: { cap_tokens: 1 } } }), null, 2));
    commit('colliding deliver');
    expect(refusal(() => upgrade(lockPath)).join()).toContain('is also a layer output');
  });

  it('refuses to compose private memory', () => {
    const l = lock();
    l.layers.push({ id: 'mem', source: 'agents/builder/memory/MEMORY.md', role: 'skill', kind: 'local', owner: 'builder', reason: 'x' });
    put('agents/builder/memory/MEMORY.md', '# index\n');
    put('agents/builder/composition/harness.lock.json', JSON.stringify(l, null, 2));
    commit('memory layer');
    expect(refusal(() => upgrade(lockPath)).join()).toContain("under builder's memory root");
  });
});
