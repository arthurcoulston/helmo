// What a reader actually sees about execution policy, rendered from the real
// component against the real resolver (R-57, H-3898).
//
// Nothing here states a policy by hand: every fixture is a real git repository
// on disk, read by `seatExecutionPolicy` — the same resolver the launcher
// projects its environment from. A view fed a stated policy would prove only
// that the fixture renders, and the finding this section exists for is one
// nobody noticed for two months because the surface never showed it.
//
// The readings aimed at, each a way this surface could mislead:
//   - a seat whose commits are attributed to an agent reading as normal
//   - an unpinned author reading as enforcement
//   - a repo-local override disappearing into the effective value
//   - the spelled cwd being shown as the one that governs
//   - a row that looks clean while the sheet says otherwise
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { renderToStaticMarkup } = await import('react-dom/server');
const React = await import('react');
const { seatExecutionPolicy } = await import('../../runtime/src/team.ts');
const { gitConfigReader } = await import('../../runtime/src/execution-policy.ts');
const { ExecutionPolicy, TeamView, authorshipState } = await import('../src/TeamView.tsx');

const made = [];
/** A real repository with a stated identity, because the resolver asks git and
 *  a stub would prove only that the stub was read. */
function repo(identity) {
  const dir = mkdtempSync(join(tmpdir(), 'team-exec-'));
  made.push(dir);
  mkdirSync(join(dir, 'agents', 'mason'), { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
  for (const [key, value] of Object.entries(identity)) {
    execFileSync('git', ['-C', dir, 'config', key, value], { stdio: 'ignore' });
  }
  return { dir, cwd: join(dir, 'agents', 'mason') };
}

function loop(cwd) {
  return {
    name: 'mason', seat: 'mason', peer_sessions: ['rev:mason'], workstream: 'estate-ui', cwd,
    runtime: 'claude', model: 'claude-opus-5', constitution: join(cwd, 'PROFILE.md'),
    version: '0.7', pace: 1, idle_floor_s: 0, choices: [], fallbacks: [],
  };
}

function policyFor(cwd) {
  // GIT_CONFIG_GLOBAL/NOSYSTEM so the machine running the test does not supply
  // the identity the fixture is meant to state — a test that passes because
  // Arthur's own `.gitconfig` answered proves nothing about a seat elsewhere.
  const prev = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = join(tmpdir(), 'team-exec-no-such-gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  try {
    return seatExecutionPolicy(loop(cwd), gitConfigReader());
  } finally {
    if (prev.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev.g;
    if (prev.s === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prev.s;
  }
}

const render = (element) => renderToStaticMarkup(element);
// `&amp;` last, or `&amp;lt;` in a body would decode to `<` and this helper
// would be inventing markup the page never sent.
const text = (html) => html.replace(/<[^>]*>/g, ' ')
  .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

describe('the execution-policy section', () => {
  it('shows the pinned author and the seat committer as two separate answers', () => {
    const { cwd } = repo({ 'user.name': 'Arthur Coulston', 'user.email': 'arthur.coulston@gmail.com' });
    const policy = policyFor(cwd);
    assert.equal(authorshipState(policy), 'enforced');
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    assert.match(out, /Arthur Coulston/);
    assert.match(out, /mason <mason@crew\.local>/);
    assert.match(out, /cannot displace it/);
    // The real directory, not the spelled one: a reader who cannot see where
    // the answer came from cannot check it.
    assert.match(out, /Read at/);
    assert.match(out, /execution-policy\/1/);
  });

  it('calls a seat address in the author field what it is, in red, with the reason', () => {
    const { cwd } = repo({ 'user.name': 'mason', 'user.email': 'mason@crew.local' });
    const policy = policyFor(cwd);
    assert.equal(authorshipState(policy), 'seat_identity');
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    assert.match(out, /attributed to an agent, not to Arthur/);
    assert.match(out, /seat identity/);
    // And not quietly: the alert is the failure status, which is what the
    // dashboard colours red.
    assert.match(render(React.createElement(ExecutionPolicy, { policy })), /failure/);
  });

  it('says plainly that an unpinned author is left to the session', () => {
    const { cwd } = repo({});
    const policy = policyFor(cwd);
    assert.equal(authorshipState(policy), 'unset');
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    assert.match(out, /Not pinned/);
    assert.match(out, /will not invent one/);
    assert.match(out, /no identity to pin/);
  });

  it('keeps both readings of an overridden field, so the override can be inspected', () => {
    const { dir, cwd } = repo({ 'user.name': 'A. Coulston', 'user.email': 'arthur.coulston@gmail.com' });
    // A second origin: the global file this test otherwise points at nothing.
    const global = join(dir, 'fake-gitconfig');
    writeFileSync(global, '[user]\n\tname = Arthur Coulston\n');
    const prev = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    let policy;
    try { policy = seatExecutionPolicy(loop(cwd), gitConfigReader()); } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev;
      delete process.env.GIT_CONFIG_NOSYSTEM;
    }
    assert.equal(policy.authorship.author.name.state, 'overridden');
    assert.equal(policy.authorship.author.name.value, 'A. Coulston');
    // An override is a legitimate git configuration and takes no colour, but
    // both files are named: "whose config said this" is the first question
    // asked of an attribution nobody expected.
    assert.equal(authorshipState(policy), 'enforced');
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    assert.match(out, /A\. Coulston/);
    assert.match(out, /more than one config file sets it/);
    assert.match(out, /fake-gitconfig/);
  });

  it('reports a configuration git cannot read, and says so rather than naming a key to set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'team-exec-loose-'));
    made.push(dir);
    // A `.git` that is not a gitfile — the shape a fixture tree uses to stop
    // an instruction walk. git reads nothing here, which is a different state
    // from a repository with no identity configured.
    writeFileSync(join(dir, '.git'), 'a boundary, not a repository\n');
    const policy = policyFor(dir);
    assert.equal(authorshipState(policy), 'unresolvable');
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    assert.match(out, /No authorship policy could be resolved/);
    assert.match(out, /could not read a configuration/);
    assert.match(out, /git could not answer at this directory/);
  });

  it('says a cwd outside any repository is one, without calling the policy unknown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'team-exec-norepo-'));
    made.push(dir);
    const global = join(dir, 'fake-gitconfig');
    writeFileSync(global, '[user]\n\tname = Arthur Coulston\n\temail = arthur.coulston@gmail.com\n');
    const prev = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    let policy;
    try { policy = seatExecutionPolicy(loop(dir), gitConfigReader()); } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev;
      delete process.env.GIT_CONFIG_NOSYSTEM;
    }
    // git resolves the machine's identity outside a repository too, and a
    // session that commits elsewhere carries it. The fact belongs on the
    // page; an alert on a policy that is in force does not.
    assert.equal(authorshipState(policy), 'enforced');
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    assert.doesNotMatch(out, /No authorship policy could be resolved/);
    assert.match(out, /which is not inside a git repository/);
  });
});

describe('the row', () => {
  function data(policy) {
    const member = {
      id: 'mason', name: 'mason', state: 'running', workstream: 'estate-ui', runtime: 'claude',
      model: 'claude-opus-5', models: ['claude-opus-5'], routing: 'rotation',
      context: {
        composed: { profile: null, skills: [], framing: { tokens: 0, note: 'n' }, tokens: 0 },
        discovered: { files: [], tokens: 0, note: 'n' },
        memory: { configured: false, index: null, files: 0, tokens: 0, note: 'n' },
        startup: 0, tokenizer: 'o200k_base', unmeasured: [],
      },
      required_context: {
        contract: { agent: 'mason', authority: { path: null, bytes: null, sha256: null, state: 'unresolvable' }, derivation: 'd', version: 'v', items: [], routes: [], unknown: null },
        roster: { failures: [], advisories: [] },
        ad_hoc: { failures: [], composes: [] },
      },
      execution_policy: policy,
      spend: { period: 'week', since: null, tokens: 0, usd: 0, sessions: 0, unknown_sessions: 0, by_model: [], by_day: [] },
    };
    return {
      period: 'week', periods: ['week'], basis: { kind: 'notional', note: 'n' }, tokenizer: 'o200k_base',
      measured_at: '2026-11-03T00:00:00.000Z', loops: [member],
      agents: { roots: [], without_loops: [], incomplete: [] },
    };
  }

  it('carries the finding onto the row, because the sheet is where it hid', () => {
    const { cwd } = repo({ 'user.name': 'mason', 'user.email': 'mason@crew.local' });
    const html = render(React.createElement(TeamView, { data: data(policyFor(cwd)), period: 'week', onPeriodChange: () => {} }));
    assert.match(text(html), /commits authored by an agent/);
  });

  it('says nothing on the row when the policy is enforced', () => {
    const { cwd } = repo({ 'user.name': 'Arthur Coulston', 'user.email': 'arthur.coulston@gmail.com' });
    const html = render(React.createElement(TeamView, { data: data(policyFor(cwd)), period: 'week', onPeriodChange: () => {} }));
    assert.doesNotMatch(text(html), /commits authored by an agent|author not pinned/);
  });
});

process.on('exit', () => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
