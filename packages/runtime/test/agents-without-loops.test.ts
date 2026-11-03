// Configured agents the roster gives no loop (R-57, H-3933 increment 6).
//
// The roster holds loops, so "every configured agent" and "every loop" were
// the same list on the Team surface while four crew constitutions and four of
// GP's had contracts no surface could read. These cases are about the two ways
// that fix can itself mislead:
//
//   - claiming completeness it does not have. A root it could not list, a link
//     it will not follow, a root past the ceiling — each has to be reported,
//     because "no agent there" and "this did not look" are different answers.
//   - reading one of these on the wrong route. There is no `[loops.<agent>]`
//     entry, so the roster route's refusal names a remedy nobody can write
//     (H-3912); the ad-hoc route is the only one configured.
//
// Every fixture is a real tree on disk, read by the same `contract()` the
// launcher refuses from — a stated contract would prove only that the stating
// renders.
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentRoots, discoverAgents, AGENT_DISCOVERY_CEILING, seatRequiredContext } from '../src/team.js';
import type { LoopConfig } from '../src/types.js';
import type { Roster } from '../src/config.js';

const LEADER = 'You are leadership. When you start, load crew `doctrine/leadership.md` and the chapters it lists.\n';
const INDEX = '# Leadership\n\n## Chapters\n\n- [agent-context.md](agent-context.md) — sizing and capping.\n';

let repo: string;
let agents: string;

beforeEach(() => {
  // The real crew shape: one repository, a doctrine directory at its root, and
  // one directory per agent under `agents/`.
  repo = mkdtempSync(join(tmpdir(), 'rev-unseated-'));
  agents = join(repo, 'agents');
  mkdirSync(join(repo, 'doctrine'), { recursive: true });
  writeFileSync(join(repo, 'doctrine', 'leadership.md'), INDEX);
  writeFileSync(join(repo, 'doctrine', 'agent-context.md'), '# Agent context\n');
  mkdirSync(agents, { recursive: true });
});

/** A profile on disk, with no roster entry. */
function profile(name: string, text = LEADER, filename = 'PROFILE.md'): string {
  mkdirSync(join(agents, name), { recursive: true });
  const path = join(agents, name, filename);
  writeFileSync(path, text);
  return path;
}

/** A loop, whose constitution is written the same way. */
function loop(name: string, text = LEADER): LoopConfig {
  return {
    name, seat: name, peer_sessions: [], workstream: 'estate-ui',
    cwd: join(agents, name), runtime: 'claude', model: 'claude-opus-5',
    constitution: profile(name, text), version: '1', pace: 1, idle_floor_s: 0,
    choices: [], fallbacks: [],
  } as unknown as LoopConfig;
}

function roster(...loops: LoopConfig[]): Roster {
  return { global: {}, providers: {}, loops: Object.fromEntries(loops.map((l) => [l.name, l])) } as unknown as Roster;
}

describe('where agents live, according to the roster itself', () => {
  it('takes the root from a configured constitution and nothing else', () => {
    const roots = agentRoots(roster(loop('mason'), loop('ward')));

    // One root, not two: both seats live under the same `agents/`.
    expect([...roots.keys()]).toEqual([agents]);
    // And what a constitution is CALLED there is derived too, rather than
    // `PROFILE.md` being hardcoded — the rule is "a file by the same name as a
    // configured one", so an estate that calls it something else still works.
    expect([...roots.get(agents)!]).toEqual(['PROFILE.md']);
  });

  it('searches every root the roster names, not just the first', () => {
    const other = mkdtempSync(join(tmpdir(), 'rev-unseated-other-'));
    const elsewhere = join(other, 'agents');
    mkdirSync(join(elsewhere, 'prime'), { recursive: true });
    writeFileSync(join(elsewhere, 'prime', 'PROFILE.md'), 'a seat in another estate\n');
    mkdirSync(join(elsewhere, 'ops'), { recursive: true });
    writeFileSync(join(elsewhere, 'ops', 'PROFILE.md'), 'an agent with no loop in another estate\n');

    const prime = { ...loop('mason'), name: 'prime', constitution: join(elsewhere, 'prime', 'PROFILE.md') } as LoopConfig;
    const found = discoverAgents(roster(loop('mason'), prime));

    expect(found.roots.sort()).toEqual([agents, elsewhere].sort());
    expect(found.without_loops.map((a) => a.id)).toEqual(['ops']);
  });

  it('ignores a constitution with no directory of siblings above it', () => {
    // A constitution at the filesystem root names no agents directory. Taking
    // `dirname` twice there would hand the whole of `/` to readdir.
    const roots = agentRoots(roster({ ...loop('mason'), constitution: '/PROFILE.md' } as LoopConfig));

    expect([...roots.keys()]).toEqual([]);
  });
});

describe('what counts as a configured agent', () => {
  it('finds a constitution that sits beside a seated one with no loop of its own', () => {
    const herald = profile('herald');
    const found = discoverAgents(roster(loop('mason')));

    expect(found.without_loops.map((a) => a.id)).toEqual(['herald']);
    expect(found.without_loops[0]!.constitution).toBe(herald);
    expect(found.incomplete).toEqual([]);
  });

  it('derives the same contract the seated reading would for the same bytes', () => {
    // The whole point of one record: an agent's visibility must not depend on
    // whether it happens to have a loop. Same profile, same doctrine, same
    // version string — if these differ, the surface has a second derivation
    // again, which is what R-57 removed.
    profile('herald');
    const found = discoverAgents(roster(loop('mason')));
    const seated = seatRequiredContext(loop('mason'));

    expect(found.without_loops[0]!.contract.version).toBe(seated.contract.version);
    expect(found.without_loops[0]!.contract.items.map((i) => `${i.rel}/${i.kind}/${i.source.state}`))
      .toEqual(seated.contract.items.map((i) => `${i.rel}/${i.kind}/${i.source.state}`));
  });

  it('never lists a seated constitution, however its path is spelled', () => {
    // `resolve` and not string equality: a roster that writes a detour through
    // `..` would otherwise have its own seat reported as having no loop.
    const detour = { ...loop('mason'), constitution: `${agents}/mason/../mason//PROFILE.md` } as LoopConfig;

    expect(discoverAgents(roster(detour)).without_loops).toEqual([]);
  });

  it('is not fooled by a directory that holds no constitution', () => {
    // GP's `agents/voice/` is exactly this: a directory in the agents root
    // with no PROFILE.md. It is not an agent, and inventing a row for it would
    // put an empty contract on the page under a name.
    mkdirSync(join(agents, 'voice'), { recursive: true });
    writeFileSync(join(agents, 'voice', 'NOTES.md'), 'not a constitution\n');

    expect(discoverAgents(roster(loop('mason'))).without_loops).toEqual([]);
  });

  it('is not fooled by a file in the agents root', () => {
    // GP's `agents/README.md`. A file is not a directory of an agent.
    writeFileSync(join(agents, 'README.md'), '# the agents in this estate\n');

    expect(discoverAgents(roster(loop('mason'))).without_loops).toEqual([]);
  });
});

describe('the route an agent with no loop actually arrives on', () => {
  it('configures ad_hoc only, and declares the other two', () => {
    profile('herald');
    const [agent] = discoverAgents(roster(loop('mason'))).without_loops;

    const routes = Object.fromEntries(agent!.contract.routes.map((r) => [r.route, r]));
    // The roster route is NOT configured: there is no `[loops.herald]`, so its
    // refusal would name a line nobody can add (H-3912).
    expect(routes['roster']!.configured).toBe(false);
    expect(routes['ad_hoc']!.configured).toBe(true);
    // And summon is still declared unsupported rather than left silent.
    expect(routes['summon']!.configured).toBe(false);
    expect(routes['summon']!.rule).toBe('unsupported');
  });

  it('composes what it resolves rather than refusing for a missing roster line', () => {
    profile('herald');
    const [agent] = discoverAgents(roster(loop('mason'))).without_loops;

    expect(agent!.ad_hoc.failures).toEqual([]);
    expect(agent!.ad_hoc.composes).toHaveLength(2);
    // The remedy a roster refusal would print, which must not appear here.
    expect(JSON.stringify(agent!.ad_hoc)).not.toMatch(/Add ".*" to \[loops\./);
  });

  it('fails on a required body nothing answers to, because no route can deliver it', () => {
    profile('kron', 'You are kron. When you start, load crew `doctrine/nothing-answers.md`.\n');
    const [agent] = discoverAgents(roster(loop('mason'))).without_loops;

    expect(agent!.ad_hoc.failures).toHaveLength(1);
    expect(agent!.ad_hoc.failures[0]).toMatch(/doctrine\/nothing-answers\.md/);
    expect(agent!.ad_hoc.composes).toEqual([]);
  });

  it('reports a wording defect as an advisory and not a failure', () => {
    // The advisory reading has nowhere else to go here: for a seated loop the
    // same sentence is reported under `roster`, and this is the only route
    // configured for an agent without one.
    profile('moxie', 'You are moxie. Consult crew `doctrine/leadership.md` when it seems useful.\n');
    const [agent] = discoverAgents(roster(loop('mason'))).without_loops;

    expect(agent!.ad_hoc.failures).toEqual([]);
    expect(agent!.ad_hoc.advisories).toHaveLength(1);
    expect(agent!.ad_hoc.advisories[0]).toMatch(/matches no known load anchor/);
  });

  it('says an unreadable constitution is unknown, never that it requires nothing', () => {
    const path = profile('walker');
    chmodSync(path, 0o000);
    try {
      const [agent] = discoverAgents(roster(loop('mason'))).without_loops;

      expect(agent!.contract.unknown).toMatch(/cannot be derived/);
      expect(agent!.contract.items).toEqual([]);
      // An undeliverable contract and an agent that requires nothing must
      // never read the same, so the route reading carries the reason too.
      expect(agent!.ad_hoc.failures).toEqual([agent!.contract.unknown]);
    } finally {
      chmodSync(path, 0o644);
    }
  });
});

describe('what the list admits it may be missing', () => {
  it('does not follow a linked agent directory, and says it did not', () => {
    // A link planted in an agents root must not make a polled surface walk
    // somewhere the roster never named. Skipped is the safe direction; silent
    // is not, because "nothing there" would be a false completeness claim.
    const outside = mkdtempSync(join(tmpdir(), 'rev-unseated-outside-'));
    mkdirSync(join(outside, 'smuggled'), { recursive: true });
    writeFileSync(join(outside, 'smuggled', 'PROFILE.md'), 'a profile outside every root\n');
    symlinkSync(join(outside, 'smuggled'), join(agents, 'smuggled'));
    loop('mason');

    const found = discoverAgents(roster(loop('mason')));

    expect(found.without_loops).toEqual([]);
    expect(found.incomplete).toHaveLength(1);
    expect(found.incomplete[0]).toMatch(/1 linked directory this surface does not follow/);
  });

  it('does not call a linked file an agent it might be missing', () => {
    // The control for the case above. A linked README is not a directory, so
    // no agent could be behind it, and reporting one would be an
    // incompleteness that cannot exist. A broken link is the same answer.
    writeFileSync(join(repo, 'README.md'), '# the estate\n');
    symlinkSync(join(repo, 'README.md'), join(agents, 'README.md'));
    symlinkSync(join(repo, 'nothing-here'), join(agents, 'broken'));
    const mason = loop('mason');

    expect(discoverAgents(roster(mason)).incomplete).toEqual([]);
  });

  it('refuses a root past the ceiling rather than deriving a contract for each', () => {
    for (let i = 0; i <= AGENT_DISCOVERY_CEILING; i++) profile(`agent-${String(i).padStart(3, '0')}`);
    const found = discoverAgents(roster(loop('mason')));

    // Not one truncated list: nothing from that root, and the reason named.
    expect(found.without_loops).toEqual([]);
    expect(found.incomplete[0]).toMatch(new RegExp(`past the ${AGENT_DISCOVERY_CEILING} this surface enumerates`));
  });

  it('stays under the ceiling without complaint', () => {
    // The control for the case above: at the ceiling it still answers, so the
    // bound is a bound and not an off-by-one that hides a real estate.
    for (let i = 0; i < AGENT_DISCOVERY_CEILING - 1; i++) profile(`agent-${String(i).padStart(3, '0')}`);
    const found = discoverAgents(roster(loop('mason')));

    expect(found.without_loops).toHaveLength(AGENT_DISCOVERY_CEILING - 1);
    expect(found.incomplete).toEqual([]);
  });

  it('names a root it could not list', () => {
    profile('herald');
    // Built before the root is locked: it writes its own profile.
    const mason = loop('mason');
    chmodSync(agents, 0o000);
    try {
      const found = discoverAgents(roster(mason));

      expect(found.without_loops).toEqual([]);
      expect(found.incomplete).toHaveLength(1);
      expect(found.incomplete[0]).toMatch(/could not be listed/);
      // The root is still named, so a reader knows WHICH place is unanswered.
      expect(found.incomplete[0]).toContain(agents);
    } finally {
      chmodSync(agents, 0o755);
    }
  });

  it('claims completeness only for the roots it searched', () => {
    // A profile tree this installation configures nothing in is not found, and
    // that is correct — the roots are the roster's own, never a caller's path.
    const unrelated = mkdtempSync(join(tmpdir(), 'rev-unseated-unrelated-'));
    mkdirSync(join(unrelated, 'agents', 'stranger'), { recursive: true });
    writeFileSync(join(unrelated, 'agents', 'stranger', 'PROFILE.md'), LEADER);

    const found = discoverAgents(roster(loop('mason')));

    expect(found.without_loops).toEqual([]);
    expect(found.roots).toEqual([agents]);
    expect(found.incomplete).toEqual([]);
  });
});
