// What a reader actually sees about required context, rendered from the real
// component against the real resolver (R-57, H-3896).
//
// The point of the section is that it cannot disagree with enforcement, so
// nothing here states a contract by hand: every fixture is a real profile tree
// on disk, read by `seatRequiredContext` — the same `contract()`/`enforce()`
// the launcher refuses from. A view fed a fixture would prove only that the
// fixture renders.
//
// The readings aimed at, each a way this surface could mislead:
//   - a seat the launcher refuses looking the same as one it does not
//   - an undeliverable contract reading as a seat that requires nothing
//   - a conditional read aimed at nothing reading as a refusal, or as fine
//   - the summon route's silence reading as coverage
//   - a contract version absent, so no receipt could ever name a reading
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { renderToStaticMarkup } = await import('react-dom/server');
const React = await import('react');
const { discoverAgents, seatExecutionPolicy, seatRequiredContext } = await import('../../runtime/src/team.ts');
const { gitConfigReader } = await import('../../runtime/src/execution-policy.ts');
const { RequiredContext, TeamView, contractState } = await import('../src/TeamView.tsx');

const LEADER = 'You are one of three in the leadership of a many-agent team. When you start, load crew\n`doctrine/leadership.md` and the chapters it lists; that expertise is yours to carry.\n';
const INDEX = '# Leadership\n\n## Chapters\n\n- [agent-context.md](agent-context.md) — sizing and capping.\n';

/** A real crew-shaped tree, because the resolver walks up from the profile to
 *  find the repo and a stated tree would stub that out. */
function tree(profile, doctrine = { 'leadership.md': INDEX, 'agent-context.md': '# Agent context\n' }) {
  const repo = mkdtempSync(join(tmpdir(), 'team-required-'));
  mkdirSync(join(repo, 'agents', 'mason'), { recursive: true });
  mkdirSync(join(repo, 'doctrine'), { recursive: true });
  writeFileSync(join(repo, 'agents', 'mason', 'PROFILE.md'), profile);
  for (const [name, body] of Object.entries(doctrine)) writeFileSync(join(repo, 'doctrine', name), body);
  return { repo, constitution: join(repo, 'agents', 'mason', 'PROFILE.md'), doctrine: (name) => join(repo, 'doctrine', name) };
}

/** The page AND the member section. Radix renders a closed Sheet as nothing,
 *  so the section the sheet holds is rendered on its own: `page` is what a
 *  reader sees in the table, `section` what they see after opening a member,
 *  and both readings matter. */
function page({ profile, skills = [], doctrine, constitution: override }) {
  const t = tree(profile, doctrine);
  try {
    const loop = { name: 'mason', cwd: t.repo, runtime: 'claude', constitution: override ?? t.constitution, skills: skills.map(t.doctrine) };
    const required = seatRequiredContext(loop);
    const member = {
      id: 'mason', name: 'mason', state: 'IDLE', workstream: 'estate-ui', runtime: 'claude', model: 'claude-opus-5',
      models: ['claude-opus-5'], routing: 'rotation',
      context: {
        composed: { profile: null, skills: [], framing: { tokens: 0, note: 'none' }, tokens: 0 },
        discovered: { files: [], tokens: 0, note: 'none' },
        memory: { configured: false, index: null, files: 0, tokens: 0, note: 'no memory directory configured' },
        startup_tokens: 0, session_cap: null, unmeasured: ['the CLI prompt'], tokenizer: 'js-tiktoken o200k_base',
      },
      required_context: required,
      execution_policy: seatExecutionPolicy(loop, gitConfigReader()),
      spend: { period: '7d', since: null, tokens: 0, usd: 0, sessions: 0, unknown_sessions: 0, by_model: [], by_day: [] },
    };
    const data = {
      period: '7d', periods: ['7d'], tokenizer: 'js-tiktoken o200k_base',
      basis: { dollars: 'Notional.', tokens: 'Metered.', coverage: 'Metered sessions only.' },
      loops: [member],
      // The real discovery over this fixture's own tree: `mason` is the only
      // constitution in it, and it is seated. A hand-written empty here would
      // make the page reading below a test of a stub.
      agents: discoverAgents({ loops: { mason: loop } }),
    };
    return {
      required,
      t,
      html: renderToStaticMarkup(React.createElement(TeamView, { data, period: '7d', onPeriodChange: () => {} })),
      section: renderToStaticMarkup(React.createElement(RequiredContext, { required })),
    };
  } finally {
    rmSync(t.repo, { recursive: true, force: true });
  }
}

describe('required context, as a reader sees it', () => {
  it('shows each declared body, its kind and the bytes that answered to its name', () => {
    const { required, section } = page({ profile: LEADER, skills: ['leadership.md', 'agent-context.md'] });

    assert.equal(contractState(required), 'honoured');
    assert.match(section, /delivered as declared/);
    for (const item of required.contract.items) {
      assert.match(section, new RegExp(item.rel.replace(/[./]/g, '\\$&')));
      assert.match(section, new RegExp(item.source.sha256.slice(0, 12)));
    }
    // The chapter says which index claimed it: the contract can change because
    // an index did, with no profile edited, and a reader has to be able to see
    // that is what happened.
    assert.match(section, /listed in doctrine\/leadership.md/);
    assert.match(section, /required/);
    // The version a receipt names. Without it on the page, no later evidence
    // could ever say which reading of the policy it was evidence about.
    assert.match(section, new RegExp(`Contract ${required.contract.version}`));
  });

  it('names the exact roster line for a body the configuration does not hand over', () => {
    const { required, html, section } = page({ profile: LEADER, skills: [] });

    assert.equal(contractState(required), 'refused');
    assert.match(section, /The launcher refuses this seat/);
    assert.match(section, /Add &quot;.*doctrine\/leadership.md&quot; to \[loops.mason\] skills in the roster/);
    // And the page says so without the sheet opened: an operator who reads the
    // table sees the refusal, which is what a month of invisibility cost.
    assert.match(html, /1 seat is refused for missing required context/);
    assert.match(html, /launch refused/);
  });

  it('reads an undeliverable contract as unknown, not as an empty one', () => {
    const { required, section } = page({ profile: LEADER, constitution: '/nowhere/PROFILE.md' });

    assert.equal(required.contract.unknown, 'constitution unreadable, so what mason is required to start with cannot be derived: /nowhere/PROFILE.md');
    assert.match(section, /This contract could not be derived/);
    assert.doesNotMatch(section, /This profile names no estate instruction file/);
    assert.equal(contractState(required), 'refused');
  });

  it('marks a conditional read nothing answers to without calling it a refusal', () => {
    const { required, html, section } = page({ profile: 'At an assignment, read crew `doctrine/ghost.md`.\n' });

    assert.equal(contractState(required), 'advisory');
    assert.deepEqual(required.roster.failures, []);
    assert.match(html, /needs your wording/);
    assert.match(section, /nothing answers to it/);
    assert.match(section, /not a launch obligation/);
  });

  it('declares the routes it does not serve rather than leaving them silent', () => {
    const { section } = page({ profile: LEADER, skills: ['leadership.md', 'agent-context.md'] });

    assert.match(section, /summon<\/span> — not configured here · unsupported/);
    assert.match(section, /Helmo does not serve the summon route/);
    assert.match(section, /roster<\/span> — configured · refuse/);
    // The desk route, which this page did not mention at all until H-3933
    // increment 11b — neither supported nor declared unsupported, which is the
    // state a reader cannot tell from coverage.
    assert.match(section, /desk<\/span> — not configured here · unsupported/);
    assert.match(section, /Helmo does not serve a desk session/);
  });

  it('says the section is policy, never a receipt', () => {
    const { section } = page({ profile: LEADER, skills: ['leadership.md', 'agent-context.md'] });

    assert.match(section, /not evidence that any session received it/);
  });
});
