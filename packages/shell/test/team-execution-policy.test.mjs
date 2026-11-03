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
// The work record's own declaration, which the composed server hands the Team
// routes. Imported here rather than stated, for the same reason the git
// identity is read rather than stubbed: a stated list would prove the fixture
// renders, and the finding is that the surface showed no list at all.
const { loopCapabilities } = await import('../../work/src/loop-capabilities.ts');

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

function policyFor(cwd, caps) {
  // GIT_CONFIG_GLOBAL/NOSYSTEM so the machine running the test does not supply
  // the identity the fixture is meant to state — a test that passes because
  // Arthur's own `.gitconfig` answered proves nothing about a seat elsewhere.
  const prev = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = join(tmpdir(), 'team-exec-no-such-gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  try {
    return seatExecutionPolicy(loop(cwd), gitConfigReader(), caps);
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
    assert.match(text(html), /author is an agent/);
  });

  it('says nothing on the row when the policy is enforced', () => {
    const { cwd } = repo({ 'user.name': 'Arthur Coulston', 'user.email': 'arthur.coulston@gmail.com' });
    const html = render(React.createElement(TeamView, { data: data(policyFor(cwd)), period: 'week', onPeriodChange: () => {} }));
    assert.doesNotMatch(text(html), /author is an agent|author not pinned/);
  });
});

process.on('exit', () => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

/** A `.claude` settings file at a cwd, written where the host would read it —
 *  at the session's own directory, never at the repo root. */
function settings(cwd, name, body) {
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', name), body);
}

describe('the memory-destination axis, as a reader sees it (H-3899)', () => {
  it('separates what the launcher closes from what only the cwd can close', () => {
    // The reading that went unseen for 65 days. The launcher's own override
    // covers every session it starts; a desk session or a summon here is
    // closed by nothing, and a single answer for both is what let a switch at
    // a repo root read as closed for a seat the host never read it for.
    const { cwd } = repo({});
    const out = text(render(React.createElement(ExecutionPolicy, { policy: policyFor(cwd) })));
    assert.match(out, /sessions this launcher starts host memory closed/);
    assert.match(out, /CLAUDE_CODE_DISABLE_AUTO_MEMORY=1/);
    assert.match(out, /a desk session or a summon here host memory open/);
    // And it says WHY, in the host's own rule rather than as a verdict.
    assert.match(out, /does not walk up to the repo root/);
  });

  it('reads the switch at the cwd the host actually reads, not at the repo root', () => {
    const { dir, cwd } = repo({});
    settings(dir, 'settings.json', '{"autoMemoryEnabled": false}');
    const atRoot = policyFor(cwd);
    assert.equal(atRoot.memory.project_setting.state, 'absent');
    assert.equal(atRoot.memory.unlaunched, 'open');
    settings(cwd, 'settings.json', '{"autoMemoryEnabled": false}');
    const atCwd = policyFor(cwd);
    assert.equal(atCwd.memory.project_setting.state, 'closed');
    assert.equal(atCwd.memory.unlaunched, 'closed');
    const out = text(render(React.createElement(ExecutionPolicy, { policy: atCwd })));
    assert.match(out, /a desk session or a summon here host memory closed/);
  });

  it('shows an untracked local file that re-opens the channel, rather than losing it in the answer', () => {
    // `settings.local.json` is untracked, outranks `settings.json`, and no
    // commit shows it — the same reason the authorship origins are kept whole.
    const { cwd } = repo({});
    settings(cwd, 'settings.json', '{"autoMemoryEnabled": false}');
    settings(cwd, 'settings.local.json', '{"autoMemoryEnabled": true}');
    const policy = policyFor(cwd);
    assert.equal(policy.memory.project_setting.state, 'open');
    assert.equal(policy.memory.project_setting.origins.length, 2);
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    assert.match(out, /settings\.local\.json/);
    assert.match(out, /Merged by key, last wins/);
  });

  it('does not let a local file silent on the key undo a committed close', () => {
    // The host merges BY KEY. A local file that sets other things leaves the
    // close standing, and reading whole-file precedence here would report a
    // seat as open that is in fact closed.
    const { cwd } = repo({});
    settings(cwd, 'settings.json', '{"autoMemoryEnabled": false}');
    settings(cwd, 'settings.local.json', '{"permissions": {}}');
    assert.equal(policyFor(cwd).memory.project_setting.state, 'closed');
  });

  it('refuses to read a value that is not false as a closure', () => {
    const { cwd } = repo({});
    settings(cwd, 'settings.json', '{"autoMemoryEnabled": "false"}');
    const policy = policyFor(cwd);
    assert.equal(policy.memory.project_setting.state, 'open');
    assert.match(text(render(React.createElement(ExecutionPolicy, { policy }))), /which is not false/);
  });

  it('says a settings file nobody can parse is unknown, never closed', () => {
    const { cwd } = repo({});
    settings(cwd, 'settings.json', '{oops');
    const policy = policyFor(cwd);
    assert.equal(policy.memory.project_setting.state, 'unreadable');
    assert.equal(policy.memory.unlaunched, 'unknown');
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    assert.match(out, /cannot be determined here/);
    assert.match(out, /not valid JSON/);
  });
});

describe('the capability-scope axis, as a reader sees it (H-3900)', () => {
  it("names the tools the work record withholds, and why each is refused", () => {
    const { cwd } = repo({});
    const policy = policyFor(cwd, loopCapabilities);
    assert.equal(policy.capabilities.state, 'resolved');
    assert.equal(policy.capabilities.unattended, true);
    const out = text(render(React.createElement(ExecutionPolicy, { policy })));
    for (const tool of ['helmo_answer_ticket', 'helmo_set_workstream']) assert.match(out, new RegExp(tool));
    assert.match(out, /an answer is the human's decision/);
    assert.match(out, /steering the stream you draw work from/);
    // The identity it is about, and the reason the stamp is the whole
    // question — a surface naming a seat instead would describe an identity
    // the fleet may not launch.
    assert.match(out, /rev:mason/);
    assert.match(out, /stating a different kind does not make an iteration/);
    // And the escalation routes a loop does keep, so a reader does not read a
    // narrowed catalog as a loop that cannot raise anything.
    assert.match(out, /escalation routes a loop does have/);
  });

  it('says it cannot tell when it is served without the work record', () => {
    // The state this axis exists to keep apart from a scope of none: a runtime
    // serving Team without the work record has nothing to ask, and answering
    // "nothing withheld" would be the invisible enforcement again, inverted.
    const { cwd } = repo({});
    const policy = policyFor(cwd);
    assert.equal(policy.capabilities.state, 'unknown');
    assert.deepEqual(policy.capabilities.withheld, []);
    const markup = render(React.createElement(ExecutionPolicy, { policy }));
    assert.match(markup, /attention/);
    const out = text(markup);
    assert.match(out, /capability scope unknown/);
    assert.match(out, /served without the work record/);
    assert.doesNotMatch(out, /helmo_answer_ticket/);
  });

  it('states the axes this installation answers about', () => {
    // How increment 10 measured the gap by hand: every seat answered
    // ["authorship"]. A consumer asking the same question about a fourth axis
    // reads the list rather than inferring it from a missing field.
    const { cwd } = repo({});
    const policy = policyFor(cwd, loopCapabilities);
    assert.deepEqual(policy.axes, ['authorship', 'memory', 'capabilities']);
    assert.match(text(render(React.createElement(ExecutionPolicy, { policy }))), /Axes stated by this installation: authorship, memory, capabilities/);
  });
});
