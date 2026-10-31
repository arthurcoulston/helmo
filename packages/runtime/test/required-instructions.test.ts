// The launcher's own answer to H-3896: a session never starts missing an
// instruction its constitution says it starts with.
//
// Every case here is a shape the refusal must catch or must leave alone. The
// quiet failures aimed at: a required body nothing delivers reading as a seat
// that needs nothing; a chapter an index lists going unrequired; an
// on-demand read being treated as a launch obligation; a sentence the
// classifier does not recognise passing instead of failing; a body named in
// the roster but empty; and the ancestor walk resolving a file in the wrong
// repo because some outer directory happens to have the same layout.
import { describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chaptersOf, instructionDeliveryReport, pointers, requiredFor, type InstructionIO } from '../src/required-instructions.js';
import { runSession } from '../src/shim.js';
import type { GlobalConfig, LoopConfig } from '../src/types.js';

const LEADER = 'You are one of three in the leadership of a many-agent team. When you start, load crew\n`doctrine/leadership.md` and the chapters it lists; that expertise is yours to carry.\n';
const BUILDER = 'When you start, load crew `doctrine/dev-team.md`; that discipline is yours.\n';
const RESEARCHER = "At an assignment, read its project entry page and Crew's\n`doctrine/research-team.md`. The project supplies its subject.\n";

/** A stated tree instead of a built one: keys are absolute paths. `readNamed`
 *  walks up from the constitution exactly as the real reader does, so the
 *  resolution rule is under test and not stubbed past. */
function io(tree: Record<string, string>, constitution: string): InstructionIO {
  const readText = (path: string) => (path in tree ? tree[path] : null);
  return {
    readText,
    readNamed: (rel) => {
      let dir = constitution.slice(0, constitution.lastIndexOf('/'));
      for (;;) {
        const candidate = `${dir}/${rel}`;
        const text = readText(candidate);
        if (text !== null) return { path: candidate, text };
        const parent = dir.slice(0, dir.lastIndexOf('/'));
        if (!parent || parent === dir) return null;
        dir = parent;
      }
    },
    delivered: (path) => (tree[path] ?? '').length > 0,
  };
}

const CREW = {
  '/repo/agents/mason/PROFILE.md': LEADER,
  '/repo/agents/gauge/PROFILE.md': BUILDER,
  '/repo/agents/sage/PROFILE.md': RESEARCHER,
  '/repo/doctrine/leadership.md': '# Leadership\n\n## Chapters\n\n- [agent-context.md](agent-context.md) — sizing and capping.\n\n## This file is not fixed\n',
  '/repo/doctrine/agent-context.md': '# Agent context\n',
  '/repo/doctrine/dev-team.md': '# Dev team\n',
  '/repo/doctrine/research-team.md': '# Research team\n',
};

const report = (
  seat: string,
  skills: string[],
  tree: Record<string, string> = CREW,
  constitution = `/repo/agents/${seat}/PROFILE.md`,
) => instructionDeliveryReport({ name: seat, constitution, skills }, io(tree, constitution));
const failures = (...args: Parameters<typeof report>): string[] => report(...args).failures;

describe('what a constitution says the session starts with', () => {
  it('classifies each directive on its own sentence, not its paragraph', () => {
    const mixed = 'When you start, load crew `doctrine/leadership.md`. At an assignment, read `doctrine/research-team.md`.\n';
    const found = pointers(mixed);

    expect(found.map((p) => [p.path, p.kind])).toEqual([
      ['doctrine/leadership.md', 'required'],
      ['doctrine/research-team.md', 'on_demand'],
    ]);
    expect(found[0].chapters).toBe(false);
  });

  it('reads a doctrine index as the transitive half of "and the chapters it lists"', () => {
    expect(chaptersOf(CREW['/repo/doctrine/leadership.md'])).toEqual(['doctrine/agent-context.md']);
    // The heading with nothing under it is the quiet pass: an empty index must
    // read as empty, never as "no index, so nothing required".
    expect(chaptersOf('# D\n\n## Chapters\n\n## Next\n')).toEqual([]);
    expect(chaptersOf('# D\n\nno index at all\n')).toEqual([]);
  });

  it('closes the required set over the chapters, resolved to real paths', () => {
    const { required, problems, unclassified } = requiredFor(LEADER, io(CREW, '/repo/agents/mason/PROFILE.md').readNamed);

    expect(required.map((r) => r.rel)).toEqual(['doctrine/leadership.md', 'doctrine/agent-context.md']);
    expect(required.map((r) => r.path)).toEqual(['/repo/doctrine/leadership.md', '/repo/doctrine/agent-context.md']);
    expect(problems).toEqual([]);
    expect(unclassified).toEqual([]);
  });
});

describe('the refusal', () => {
  it('passes a composition that carries everything the profile claims', () => {
    expect(failures('mason', ['/repo/doctrine/leadership.md', '/repo/doctrine/agent-context.md'])).toEqual([]);
  });

  it('refuses an undelivered body, naming the exact roster line that fixes it', () => {
    expect(failures('mason', [])).toEqual([
      'mason: required instruction doctrine/leadership.md is not delivered — the profile says the session starts with it, and the launch composes only /repo/agents/mason/PROFILE.md. Add "/repo/doctrine/leadership.md" to [loops.mason] skills in the roster.',
      'mason: required instruction doctrine/agent-context.md is not delivered — the profile says the session starts with it, and the launch composes only /repo/agents/mason/PROFILE.md. Add "/repo/doctrine/agent-context.md" to [loops.mason] skills in the roster.',
    ]);
  });

  it('refuses a chapter the index lists even when the index itself is delivered', () => {
    expect(failures('mason', ['/repo/doctrine/leadership.md'])).toEqual([
      expect.stringContaining('doctrine/agent-context.md is not delivered'),
    ]);
  });

  it('counts the constitution itself as delivery', () => {
    const tree = { ...CREW, '/repo/doctrine/dev-team.md': BUILDER };
    expect(failures('gauge', [], tree, '/repo/doctrine/dev-team.md')).toEqual([]);
  });

  it('leaves an on-demand read alone — the profile made it conditional', () => {
    expect(failures('sage', [])).toEqual([]);
  });

  // The one deliberate non-refusal, and the reason is scope, not leniency: an
  // unclassifiable sentence claims nothing about launch, so there is nothing
  // for the launcher to breach — while refusing it would stop every seat in
  // every installation whose profiles are merely worded differently. GP's
  // roster has five. crew's delivery.mjs fails red on the same sentence at
  // rest, over the corpus it governs, where that costs a check and not a fleet.
  it('reports a directive matching no known anchor, and does not refuse the launch', () => {
    const tree = { ...CREW, '/repo/agents/page/PROFILE.md': 'Consult crew `doctrine/dev-team.md` when it helps.\n' };
    const { failures: f, advisories } = report('page', [], tree);

    expect(f).toEqual([]);
    expect(advisories).toEqual([
      expect.stringContaining('page: directive naming doctrine/dev-team.md matches no known load anchor, so nothing here says whether the launch must carry it'),
    ]);
  });

  it('reports the GP wordings rather than stopping those seats', () => {
    const tree = {
      ...CREW,
      '/repo/agents/builder/PROFILE.md': 'Load `doctrine/dev-team.md` when shipping product code, and read the foundation whole.\n',
      '/repo/agents/research-lead/PROFILE.md': 'Read the directive, project entry page and `doctrine/research-team.md`.\n',
    };
    for (const seat of ['builder', 'research-lead']) {
      const { failures: f, advisories } = report(seat, [], tree);
      expect(f).toEqual([]);
      expect(advisories).toHaveLength(1);
    }
  });

  it('refuses a required file no ancestor of the profile holds', () => {
    const tree = { ...CREW, '/repo/agents/ward/PROFILE.md': 'When you start, load crew `doctrine/ghost.md`.\n' };
    expect(failures('ward', [], tree)).toEqual([
      expect.stringContaining('required instruction doctrine/ghost.md is named by the profile and no file answers to it'),
    ]);
  });

  it('refuses a chapter the index claims but nothing provides', () => {
    const tree = {
      ...CREW,
      '/repo/doctrine/leadership.md': '# Leadership\n\n## Chapters\n\n- [missing.md](missing.md) — a chapter nobody wrote.\n',
    };
    expect(failures('mason', ['/repo/doctrine/leadership.md'], tree)).toEqual([
      expect.stringContaining("doctrine/missing.md, listed in doctrine/leadership.md's own Chapters index, cannot be read"),
    ]);
  });

  it('refuses a required body named in the roster and empty', () => {
    const tree = { ...CREW, '/repo/doctrine/agent-context.md': '' };
    // Empty reads as present to the ancestor walk, so without this the file
    // would be "supplied" and the composition would carry nothing.
    expect(failures('mason', ['/repo/doctrine/leadership.md', '/repo/doctrine/agent-context.md'], tree)).toEqual([
      'mason: required instruction doctrine/agent-context.md is named in the roster and is missing or empty: /repo/doctrine/agent-context.md',
    ]);
  });

  it('resolves to the nearest repo, not an outer directory with the same layout', () => {
    const tree = {
      '/outer/doctrine/leadership.md': '# Not the one\n',
      '/outer/doctrine/agent-context.md': '# Not the one\n',
      '/outer/crew/agents/mason/PROFILE.md': LEADER,
      '/outer/crew/doctrine/leadership.md': CREW['/repo/doctrine/leadership.md'],
      '/outer/crew/doctrine/agent-context.md': '# Agent context\n',
    };
    const constitution = '/outer/crew/agents/mason/PROFILE.md';

    expect(instructionDeliveryReport(
      { name: 'mason', constitution, skills: ['/outer/crew/doctrine/leadership.md', '/outer/crew/doctrine/agent-context.md'] },
      io(tree, constitution),
    ).failures).toEqual([]);
    // And the outer copy does NOT satisfy it: same relative path, different bytes.
    expect(instructionDeliveryReport(
      { name: 'mason', constitution, skills: ['/outer/doctrine/leadership.md', '/outer/doctrine/agent-context.md'] },
      io(tree, constitution),
    ).failures).toEqual([
      expect.stringContaining('Add "/outer/crew/doctrine/leadership.md"'),
      expect.stringContaining('Add "/outer/crew/doctrine/agent-context.md"'),
    ]);
  });

  it('says what it cannot derive when the constitution is unreadable', () => {
    expect(instructionDeliveryReport({ name: 'mason', constitution: '/repo/agents/gone/PROFILE.md', skills: [] }, io(CREW, '/repo/agents/gone/PROFILE.md')).failures)
      .toEqual(['constitution unreadable, so what mason is required to start with cannot be derived: /repo/agents/gone/PROFILE.md']);
  });
});

// H-3912: the refusal above was designed against the roster route and proved
// there, and `rev session-spec --cwd --constitution` reached the same function
// with no roster entry to add a line to and no --skills flag to pass one. The
// refusal fired, its remedy was uncreatable, and herald and walker could not
// compose a meeting at all. On that route the derivation already knows each
// body's absolute path, so it hands it over instead of refusing.
describe('a session described ad hoc (H-3912)', () => {
  const adHoc = (
    seat: string,
    skills: string[],
    tree: Record<string, string> = CREW,
    constitution = `/repo/agents/${seat}/PROFILE.md`,
  ) => instructionDeliveryReport({ name: seat, constitution, skills }, io(tree, constitution), 'ad_hoc');

  it('composes what the roster route would refuse, in derivation order', () => {
    const { failures: f, compose } = adHoc('mason', []);

    expect(f).toEqual([]);
    expect(compose).toEqual(['/repo/doctrine/leadership.md', '/repo/doctrine/agent-context.md']);
  });

  it('composes only what is still missing when the caller already carries some', () => {
    const { failures: f, compose } = adHoc('mason', ['/repo/doctrine/leadership.md']);

    expect(f).toEqual([]);
    expect(compose).toEqual(['/repo/doctrine/agent-context.md']);
  });

  // The route composing instead of refusing must not become a route that
  // cannot refuse: a body nothing can deliver is still a stopped launch, and
  // the message has to name what is fixable from here rather than a roster
  // section this seat does not have.
  it('still refuses a required file no ancestor of the profile holds', () => {
    const tree = { ...CREW, '/repo/agents/walker/PROFILE.md': 'When you start, load crew `doctrine/ghost.md`.\n' };
    const { failures: f, compose } = adHoc('walker', [], tree);

    expect(f).toEqual([
      expect.stringContaining('required instruction doctrine/ghost.md is named by the profile and no file answers to it'),
    ]);
    expect(compose).toEqual([]);
  });

  it('refuses an empty required body rather than composing nothing under its name', () => {
    const tree = { ...CREW, '/repo/doctrine/agent-context.md': '' };
    const { failures: f, compose } = adHoc('mason', [], tree);

    expect(f).toEqual([
      'mason: required instruction doctrine/agent-context.md resolves to /repo/doctrine/agent-context.md, which is empty — this session is described ad hoc, so there is no other body it could be given. Write that file.',
    ]);
    expect(compose).toEqual(['/repo/doctrine/leadership.md']);
  });

  it('leaves the roster route refusing, with its own remedy', () => {
    expect(failures('mason', [])).toHaveLength(2);
    expect(report('mason', []).compose).toEqual([]);
    expect(failures('mason', [])[0]).toContain('[loops.mason] skills in the roster');
  });
});

// The unit cases above are the contract; this one proves the launcher applies
// it, on the same path the pre-flight for a missing constitution takes.
describe('runSession refuses the launch (H-3896)', () => {
  function tree(): { home: string; constitution: string; doctrine: string; chapter: string } {
    const home = mkdtempSync(join(tmpdir(), 'rev-required-'));
    const repo = join(home, 'crew');
    mkdirSync(join(repo, 'agents', 'mason'), { recursive: true });
    mkdirSync(join(repo, 'doctrine'), { recursive: true });
    const constitution = join(repo, 'agents', 'mason', 'PROFILE.md');
    const doctrine = join(repo, 'doctrine', 'leadership.md');
    const chapter = join(repo, 'doctrine', 'agent-context.md');
    writeFileSync(constitution, LEADER);
    writeFileSync(doctrine, CREW['/repo/doctrine/leadership.md']);
    writeFileSync(chapter, '# Agent context\n');
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0, result: 'done', is_error: false })}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    return { home, constitution, doctrine, chapter };
  }

  const g = { helmo_mcp_server: '/tmp/helmo.mjs' } as GlobalConfig;
  const loop = (home: string, constitution: string, skills: string[]): LoopConfig =>
    ({ name: 'mason', runtime: 'claude', model: 'm', version: '0', cwd: home, constitution, skills } as LoopConfig);

  it('rc 78 apparatus when a required body is not composed, and runs when it is', async () => {
    const { home, constitution, doctrine, chapter } = tree();
    const before = { PATH: process.env['PATH'], REV_HOME: process.env['REV_HOME'] };
    process.env['PATH'] = `${join(home, 'bin')}:${before.PATH}`;
    process.env['REV_HOME'] = home;
    try {
      const refused = await runSession(g, loop(home, constitution, []), 'prompt');
      expect(refused).toMatchObject({ rc: 78, cls: 'apparatus' });
      expect(refused.outputTail).toContain('required instructions not delivered (H-3896)');
      expect(refused.outputTail).toContain(`Add "${doctrine}" to [loops.mason] skills`);
      // Nothing was spawned: a refused launch costs no tokens.
      expect(refused.outputTail).not.toContain('done');

      const ran = await runSession(g, loop(home, constitution, [doctrine, chapter]), 'prompt');
      expect(ran.rc).toBe(0);
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      execFileSync('rm', ['-rf', home]);
    }
  });

  it('leaves the mock runtime alone — it composes no prompt to be missing from', async () => {
    const { home, constitution } = tree();
    const before = process.env['REV_HOME'];
    process.env['REV_HOME'] = home;
    try {
      const result = await runSession(g, { ...loop(home, constitution, []), runtime: 'mock' } as LoopConfig, 'prompt');
      // Whatever the mock makes of this home, it is never turned away for an
      // instruction it was never going to compose.
      expect(result.outputTail ?? '').not.toContain('H-3896');
    } finally {
      if (before === undefined) delete process.env['REV_HOME']; else process.env['REV_HOME'] = before;
      execFileSync('rm', ['-rf', home]);
    }
  });
});
