// What a reader sees about a configured agent the roster gives no loop
// (R-57, H-3933 increment 6).
//
// Before this the page counted its loops and called them the configured
// members, while four crew constitutions and four of GP's had contracts no
// surface could read. So the readings aimed at here are the ways showing them
// could still mislead:
//   - the count or the footer claiming coverage the page does not have
//   - one of these read on the roster route, printing a remedy — "add this
//     line to [loops.<agent>]" — that nobody can write (H-3912)
//   - a document assembled without the discovery half reading as "every
//     configured agent has a loop"
//   - a refused agent with no loop reading as a stopped seat, or not at all
//
// Nothing here states a contract by hand: every fixture is a real tree read by
// `discoverAgents`, the same `contract()` the launcher refuses from.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { renderToStaticMarkup } = await import('react-dom/server');
const React = await import('react');
const { discoverAgents, seatExecutionPolicy } = await import('../../runtime/src/team.ts');
const { gitConfigReader } = await import('../../runtime/src/execution-policy.ts');
const { AgentsWithoutLoops, TeamView, agentContractState } = await import('../src/TeamView.tsx');

const LEADER = 'You are leadership. When you start, load crew `doctrine/leadership.md` and the chapters it lists.\n';
const INDEX = '# Leadership\n\n## Chapters\n\n- [agent-context.md](agent-context.md) — sizing and capping.\n';

/** A real crew-shaped estate: one seated loop, and whatever else is configured
 *  beside it. The resolver walks up from a profile to find the repository, so
 *  a stated tree would stub out the half that matters. */
function estate(unseated = { herald: LEADER }) {
  const repo = mkdtempSync(join(tmpdir(), 'team-unseated-'));
  mkdirSync(join(repo, 'doctrine'), { recursive: true });
  writeFileSync(join(repo, 'doctrine', 'leadership.md'), INDEX);
  writeFileSync(join(repo, 'doctrine', 'agent-context.md'), '# Agent context\n');
  for (const name of ['mason', ...Object.keys(unseated)]) mkdirSync(join(repo, 'agents', name), { recursive: true });
  writeFileSync(join(repo, 'agents', 'mason', 'PROFILE.md'), LEADER);
  for (const [name, text] of Object.entries(unseated)) writeFileSync(join(repo, 'agents', name, 'PROFILE.md'), text);
  const loop = {
    name: 'mason', seat: 'mason', workstream: 'estate-ui', runtime: 'claude', model: 'claude-opus-5',
    cwd: join(repo, 'agents', 'mason'), constitution: join(repo, 'agents', 'mason', 'PROFILE.md'), skills: [],
  };
  return { repo, loop, agents: discoverAgents({ loops: { mason: loop } }) };
}

/** A member row, filled only as far as this file's readings need: the contract
 *  half is covered by team-required-context.test.mjs. */
function member(loop) {
  return {
    id: loop.name, name: loop.name, state: 'IDLE', workstream: 'estate-ui', runtime: 'claude', model: 'claude-opus-5',
    models: ['claude-opus-5'], routing: 'rotation',
    context: {
      composed: { profile: null, skills: [], framing: { tokens: 0, note: 'none' }, tokens: 0 },
      discovered: { files: [], tokens: 0, note: 'none' },
      memory: { configured: false, index: null, files: 0, tokens: 0, note: 'no memory directory configured' },
      startup_tokens: 0, session_cap: null, unmeasured: ['the CLI prompt'], tokenizer: 'js-tiktoken o200k_base',
    },
    required_context: { contract: { agent: loop.name, authority: { path: loop.constitution, bytes: 1, sha256: 'a'.repeat(64), state: 'present' }, derivation: 'd', version: 'v', items: [], routes: [], unknown: null }, roster: { failures: [], advisories: [] }, ad_hoc: { failures: [], composes: [] } },
    // Read by the real resolver over this fixture's own cwd, as the contract
    // above would be: the row renders the authorship word, so a member
    // without this field takes the whole page down rather than the one cell.
    execution_policy: seatExecutionPolicy(loop, gitConfigReader()),
    spend: { period: '7d', since: null, tokens: 0, usd: 0, sessions: 0, unknown_sessions: 0, by_model: [], by_day: [] },
  };
}

/** The whole page, and the section on its own. Both matter: a reader who never
 *  scrolls sees the count and the alerts, and a reader who does sees the
 *  contracts. */
function page(unseated) {
  const e = estate(unseated);
  try {
    const data = {
      period: '7d', periods: ['7d'], tokenizer: 'js-tiktoken o200k_base',
      basis: { dollars: 'Notional.', tokens: 'Metered.', coverage: 'Metered sessions only.' },
      loops: [member(e.loop)],
      agents: e.agents,
    };
    return {
      agents: e.agents,
      html: renderToStaticMarkup(React.createElement(TeamView, { data, period: '7d', onPeriodChange: () => {} })),
      section: renderToStaticMarkup(React.createElement(AgentsWithoutLoops, { agents: e.agents })),
    };
  } finally {
    rmSync(e.repo, { recursive: true, force: true });
  }
}

describe('a configured agent the roster gives no loop', () => {
  it('appears on the page, with the contract version a receipt would name', () => {
    const { agents, section } = page();

    assert.equal(agents.without_loops.length, 1);
    const [herald] = agents.without_loops;
    assert.match(section, /herald/);
    assert.match(section, /no Rev loop/);
    // The version, so a later reading can say which policy it is about — and
    // so this row can be compared to crew's own at-rest derivation.
    assert.match(section, new RegExp(`Contract ${herald.contract.version}`));
    // Each declared body, with the bytes that answered to its name.
    for (const item of herald.contract.items) {
      assert.match(section, new RegExp(item.rel.replace(/[./]/g, '\\$&')));
      assert.match(section, new RegExp(item.source.sha256.slice(0, 12)));
    }
  });

  it('is counted separately from the loops, so neither count stands for both', () => {
    const { html } = page();

    assert.match(html, /1 configured member with a Rev loop/);
    assert.match(html, /1 configured without one/);
  });

  it('says what it would be given, never a roster line to add', () => {
    const { agents, section } = page();

    assert.equal(agentContractState(agents.without_loops[0]), 'honoured');
    assert.match(section, /given 2 bodies by the launcher itself/);
    // The roster refusal's remedy. There is no [loops.herald] to edit, so
    // printing it would send a reader to a section that does not exist.
    assert.doesNotMatch(section, /Add &quot;.*&quot; to \[loops\./);
    assert.doesNotMatch(section, /launcher refuses this seat/);
  });

  it('shows the roster route as not configured and summon as unsupported', () => {
    const { section } = page();

    assert.match(section, /roster<\/span> — not configured here/);
    assert.match(section, /ad_hoc<\/span> — configured/);
    assert.match(section, /summon<\/span> — not configured here · unsupported/);
  });

  it('names the directory it searched, so the completeness claim can be checked', () => {
    const { agents, section } = page();

    assert.match(section, new RegExp(agents.roots[0].replace(/[./]/g, '\\$&')));
    assert.match(section, /Nothing here takes a path from a request/);
  });

  it('says a required body nothing answers to is undeliverable, and alerts the page', () => {
    const { agents, html, section } = page({ kron: 'You are kron. When you start, load crew `doctrine/absent.md`.\n' });

    assert.equal(agentContractState(agents.without_loops[0]), 'refused');
    assert.match(section, /cannot be given what it claims/);
    assert.match(section, /doctrine\/absent\.md/);
    // On the page itself, so a refusal does not need the section scrolled to.
    assert.match(html, /1 configured agent with no loop claims context it cannot be given/);
    // And not under the seat heading: no loop is stopped by this.
    assert.doesNotMatch(html, /1 seat is refused/);
  });

  it('reports a wording defect as needing attention, not as a refusal', () => {
    const { agents, section } = page({ moxie: 'You are moxie. Consult crew `doctrine/leadership.md` when useful.\n' });

    assert.equal(agentContractState(agents.without_loops[0]), 'advisory');
    assert.match(section, /needs your wording/);
    assert.doesNotMatch(section, /cannot be given what it claims/);
  });

  it('claims no run evidence for it, because measurement follows a loop', () => {
    const { section } = page();

    assert.match(section, /No run of this agent is measured here/);
    assert.doesNotMatch(section, /confirmed by a run/);
  });
});

describe('when the estate configures no such agent', () => {
  it('says so, rather than showing an empty heading', () => {
    const e = estate({});
    try {
      const section = renderToStaticMarkup(React.createElement(AgentsWithoutLoops, { agents: e.agents }));

      assert.equal(e.agents.without_loops.length, 0);
      assert.match(section, /Every constitution configured beside the roster&#x27;s own has a loop/);
    } finally {
      rmSync(e.repo, { recursive: true, force: true });
    }
  });
});

describe('when the document was assembled without this reading', () => {
  it('calls it unknown and not none', () => {
    // An older or partially assembled document. "No agent has no loop" is a
    // claim this page would have no basis for, and it is the exact claim the
    // incident was: a complete-looking surface over an unanswered question.
    const section = renderToStaticMarkup(React.createElement(AgentsWithoutLoops, { agents: undefined }));

    assert.match(section, /was not answered by the server/);
    assert.match(section, /unknown, not none/);
    // And specifically NOT the sentence a genuinely empty answer earns.
    assert.doesNotMatch(section, /Every constitution configured beside/);
  });

  it('does not take the rest of the page down with it', () => {
    const e = estate();
    try {
      const data = {
        period: '7d', periods: ['7d'], tokenizer: 'js-tiktoken o200k_base',
        basis: { dollars: 'Notional.', tokens: 'Metered.', coverage: 'Metered sessions only.' },
        loops: [member(e.loop)],
      };
      const html = renderToStaticMarkup(React.createElement(TeamView, { data, period: '7d', onPeriodChange: () => {} }));

      assert.match(html, /1 configured member with a Rev loop/);
      assert.doesNotMatch(html, /configured without one/);
      assert.match(html, /unknown, not none/);
    } finally {
      rmSync(e.repo, { recursive: true, force: true });
    }
  });
});
