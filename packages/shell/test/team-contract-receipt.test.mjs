// What a reader actually sees about whether a RUN received its required
// context (R-57, H-3896) — the receipt block, beside the policy block that
// `team-required-context.test.mjs` covers.
//
// The contract here is always derived by the real `seatRequiredContext` from a
// real profile tree, for the same reason that file gives: a view fed a stated
// contract would prove only that the fixture renders. The launch history IS
// stated, because a receipt is data a session wrote and not a derivation.
//
// The readings aimed at, each a way this surface could mislead:
//   - a seat with no measured run looking like one whose contract is met
//   - a doctrine edit since the launch reading as a failed delivery
//   - a contradicted run visible only to someone who opens the member
//   - a pre-contract launch reading as a live defect after the fix landed
//   - the weaker basis for a launch that recorded no contract going unsaid
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { renderToStaticMarkup } = await import('react-dom/server');
const React = await import('react');
const { seatExecutionPolicy, seatRequiredContext } = await import('../../runtime/src/team.ts');
const { gitConfigReader } = await import('../../runtime/src/execution-policy.ts');
const { recordContract } = await import('../../runtime/src/required-context.ts');
const { contractEvidence } = await import('../../runtime/src/contract-receipt.ts');
const { ContractReceipt, TeamView, contractState, evidenceState } = await import('../src/TeamView.tsx');

const LEADER = 'You are one of three in the leadership of a many-agent team. When you start, load crew\n`doctrine/leadership.md` and the chapters it lists; that expertise is yours to carry.\n';
const INDEX = '# Leadership\n\n## Chapters\n\n- [agent-context.md](agent-context.md) — sizing and capping.\n';
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function tree(doctrine = { 'leadership.md': INDEX, 'agent-context.md': '# Agent context\n' }) {
  const repo = mkdtempSync(join(tmpdir(), 'team-receipt-'));
  mkdirSync(join(repo, 'agents', 'mason'), { recursive: true });
  mkdirSync(join(repo, 'doctrine'), { recursive: true });
  writeFileSync(join(repo, 'agents', 'mason', 'PROFILE.md'), LEADER);
  for (const [name, body] of Object.entries(doctrine)) writeFileSync(join(repo, 'doctrine', name), body);
  return { repo, constitution: join(repo, 'agents', 'mason', 'PROFILE.md'), doctrine: (name) => join(repo, 'doctrine', name) };
}

/** A settled receipt for a launch that carried `supplied` — [path, text]. */
function receipt({ supplied, recorded, supplied_confirmed = true, settled = true }) {
  return {
    schema: 'helmo.startup-context.v1', format: 1,
    id: 'dev.rev:mason:L1', installation: 'dev.rev', seat: 'mason', launch_id: 'rev:mason:4242:7:1793',
    recorded_at: '2026-11-01T00:00:00.000Z', runtime: 'claude', provider: 'claude', model: 'claude-opus-5',
    cwd: '/repo', association: { ticket_id: null, basis: 'none', detail: 'none' },
    versions: { rev_release: null, rev_commit: null, rev_dirty: null, adapter: 'claude', adapter_route: 'r', host_cli_version: null },
    ...(recorded ? { required_context: recorded } : {}),
    sources: supplied.map(([path, text], order) => ({
      order, path, role: order === 0 ? 'constitution' : 'skill', claim: 'supplied',
      channel: '--append-system-prompt-file', inclusion_reason: 'roster', state: 'read',
      content: { sha256: sha(text), bytes: Buffer.byteLength(text), retention: 'retained' },
    })),
    composed: { sha256: 'c', bytes: 1, channel: '--append-system-prompt-file', reconstructable: true },
    iteration_prompt: { sha256: null, bytes: 0, retention: 'not_retained', channel: '-p' },
    repos: [], tools: { channel: 'none', servers: [], excluded: 'none' }, unknowns: [],
    recording: { state: 'complete', errors: [] },
    ...(settled ? {
      settled: {
        at: '2026-11-01T01:00:00.000Z', outcome: 'ok', started_at: '2026-11-01T00:00:01.000Z', ended_at: '2026-11-01T01:00:00.000Z',
        provider_session_id: 's', provider_session_id_state: 'observed',
        host: { record: '/h.jsonl', cli_version: '2.1.300', cwd: '/repo', retained_prompt_bytes: 10 },
        supplied_confirmed, confirmation: supplied_confirmed === true ? 'the host retained the exact bytes' : 'the host retained no prompt',
      },
    } : {}),
  };
}

/** The page and the receipt section, from a real contract and a stated history.
 *  `editDoctrineAfter` rewrites a body AFTER the launch recorded its contract,
 *  which is how the mismatched reading is produced without stating a version. */
function page({ skills = ['leadership.md', 'agent-context.md'], recordContractAtLaunch = true, suppliedOverride, supplied_confirmed = true, settled = true, editDoctrineAfter } = {}) {
  const t = tree();
  try {
    const loop = { name: 'mason', cwd: t.repo, runtime: 'claude', constitution: t.constitution, skills: skills.map(t.doctrine) };
    const atLaunch = seatRequiredContext(loop);
    const bodies = { [t.constitution]: LEADER, [t.doctrine('leadership.md')]: INDEX, [t.doctrine('agent-context.md')]: '# Agent context\n' };
    const supplied = suppliedOverride
      ? suppliedOverride.map((n) => (n === 'PROFILE' ? [t.constitution, LEADER] : [t.doctrine(n), bodies[t.doctrine(n)]]))
      : [[t.constitution, LEADER], ...skills.map((n) => [t.doctrine(n), bodies[t.doctrine(n)]])];

    const r = receipt({ supplied, recorded: recordContractAtLaunch ? recordContract(atLaunch.contract, 'roster') : undefined, supplied_confirmed, settled });
    if (editDoctrineAfter) writeFileSync(t.doctrine(editDoctrineAfter), '# Agent context\n\nA rule added after that launch.\n');

    // Re-derived after any edit: this is today's policy, which is what the
    // surface shows and what the join compares against.
    const required = seatRequiredContext(loop);
    const evidence = contractEvidence(required.contract, 'mason', [r]);
    const member = {
      id: 'mason', name: 'mason', state: 'IDLE', workstream: 'estate-ui', runtime: 'claude', model: 'claude-opus-5',
      models: ['claude-opus-5'], routing: 'rotation',
      context: {
        composed: { profile: null, skills: [], framing: { tokens: 0, note: 'none' }, tokens: 0 },
        discovered: { files: [], tokens: 0, note: 'none' },
        memory: { configured: false, index: null, files: 0, tokens: 0, note: 'none' },
        startup_tokens: 0, session_cap: null, unmeasured: [], tokenizer: 'js-tiktoken o200k_base',
      },
      required_context: required, required_context_evidence: evidence,
      execution_policy: seatExecutionPolicy(loop, gitConfigReader()),
      spend: { period: '7d', since: null, tokens: 0, usd: 0, sessions: 0, unknown_sessions: 0, by_model: [], by_day: [] },
    };
    const data = {
      period: '7d', periods: ['7d'], tokenizer: 'js-tiktoken o200k_base',
      basis: { dollars: 'Notional.', tokens: 'Metered.', coverage: 'Metered only.' },
      loops: [member],
    };
    return {
      required, evidence,
      html: renderToStaticMarkup(React.createElement(TeamView, { data, period: '7d', onPeriodChange: () => {} })),
      section: renderToStaticMarkup(React.createElement(ContractReceipt, { evidence })),
    };
  } finally {
    rmSync(t.repo, { recursive: true, force: true });
  }
}

describe('what a run actually received, as a reader sees it', () => {
  it('shows a confirmed delivery, the named launch it is measured from, and each matching body', () => {
    const { evidence, section } = page();

    assert.equal(evidenceState(evidence), 'confirmed');
    assert.match(section, /confirmed by a run/);
    // The launch id, because "the latest" is the one row that can never be a
    // seat's own settlement.
    assert.match(section, /rev:mason:4242:7:1793/);
    assert.match(section, /never &quot;the latest&quot;|never "the latest"/);
    assert.match(section, /doctrine\/leadership\.md/);
    assert.match(section, /same bytes/);
    // The stronger basis is stated as such.
    assert.match(section, /contract this launch recorded at the time/);
  });

  it('reads independently of the policy word, so a correct configuration with no run is not met', () => {
    // The pair that matters, and the exact shape of H-3896: the roster names
    // every required body (policy honoured, nothing refused) and no settled
    // run has demonstrated it. One word cannot carry both, which is why the
    // two blocks are separate.
    const { required, evidence, section } = page({ settled: false });
    // Both words from the real derivations, not stated here.
    assert.equal(contractState(required), 'honoured');
    assert.equal(evidenceState(evidence), 'stale');
    assert.match(section, /Nothing has been measured/);
  });
});

describe('a run that did not receive its required context', () => {
  it('alerts on the page as well as in the member, so nobody has to open it', () => {
    const { evidence, html, section } = page({ skills: [], suppliedOverride: ['PROFILE'], recordContractAtLaunch: false });

    assert.equal(evidenceState(evidence), 'contradicted');
    // The row badge and the page alert, which is what makes it visible at all.
    assert.match(html, /a run did not get it/);
    assert.match(html, /did not receive required context/);
    assert.match(section, /A run did not receive what the contract requires/);
    assert.match(section, /not supplied/);
  });

  it('says a pre-contract launch may predate a fix rather than reading as a live defect', () => {
    // The real ward shape: the roster names the bodies today, and the newest
    // measured launch is from before that. Both facts have to be legible.
    const { evidence, section } = page({ suppliedOverride: ['PROFILE'], recordContractAtLaunch: false });
    assert.equal(evidence.delivery.basis, 'current');
    assert.match(section, /since been corrected/);
    assert.match(section, /weaker claim/);
  });
});

describe('policy that moved since the launch', () => {
  it('reads as a doctrine edit in words and takes no failure colour', () => {
    const { evidence, section } = page({ editDoctrineAfter: 'agent-context.md' });

    assert.equal(evidence.policy.state, 'mismatched');
    // The delivery is still confirmed: the launch carried what it was asked
    // for. Reporting drift as a failed delivery is the misreading this whole
    // two-axis split exists to prevent.
    assert.equal(evidence.delivery.state, 'confirmed');
    assert.match(section, /mismatched/);
    assert.match(section, /doctrine\/agent-context\.md was edited/);
    assert.doesNotMatch(section, /A run did not receive what the contract requires/);
  });
});

describe('when nothing has been measured', () => {
  it('says so rather than showing a contract as met', () => {
    const { evidence, html, section } = page({ settled: false });

    assert.equal(evidenceState(evidence), 'stale');
    assert.match(section, /Nothing has been measured for this seat/);
    assert.match(section, /none of them settled/);
    // And it must not claim a confirmed run anywhere on the page.
    assert.doesNotMatch(html, /confirmed by a run/);
  });

  it('reports a host that retained no prompt as unconfirmed, not as confirmed', () => {
    const { evidence, section } = page({ supplied_confirmed: null });
    assert.equal(evidenceState(evidence), 'unconfirmed');
    assert.match(section, /not confirmed by a run/);
  });
});
