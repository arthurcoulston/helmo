// The receipt half of R-57: whether a real run received what the contract
// demanded, and — just as load-bearing — when the records cannot say.
//
// Every case here is a way this join could claim more than the records hold.
// The ones aimed at: a launch that recorded no contract reading as a confirmed
// delivery; a doctrine edit reading as a failed one; a required body missing
// from a composition passing quietly (the H-3896 incident, after the fact); a
// conditional read counted as a launch obligation; the host's own
// contradiction being outvoted by a tidy per-item comparison; and a seat whose
// only receipt is the session doing the reading reading as evidence (H-3911).
import { describe, expect, it } from 'vitest';
import { contract, recordContract, type InstructionIO } from '../src/required-context.js';
import { contractEvidence } from '../src/contract-receipt.js';
import type { StartupReceipt } from '../src/startup-context.js';
import { createHash } from 'node:crypto';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const PROFILE = 'When you start, load crew `doctrine/leadership.md` and the chapters it lists.\n'
  + 'At an assignment, read crew `doctrine/research-team.md`.\n';
const LEADERSHIP = '# Leadership\n\n## Chapters\n\n- [agent-context.md](agent-context.md) — sizing.\n';
const AGENT_CONTEXT = '# Agent context\n';
const RESEARCH = '# Research team\n';

const P = '/repo/agents/mason/PROFILE.md';
const L = '/repo/doctrine/leadership.md';
const A = '/repo/doctrine/agent-context.md';
const R = '/repo/doctrine/research-team.md';

function io(tree: Record<string, string>): InstructionIO {
  const readText = (path: string) => (path in tree ? tree[path] : null);
  return {
    readText,
    readNamed: (rel) => {
      let dir = P.slice(0, P.lastIndexOf('/'));
      for (;;) {
        const candidate = `${dir}/${rel}`;
        const text = readText(candidate);
        if (text !== null) return { path: candidate, text };
        const parent = dir.slice(0, dir.lastIndexOf('/'));
        if (!parent || parent === dir) return null;
        dir = parent;
      }
    },
  };
}

const TREE = { [P]: PROFILE, [L]: LEADERSHIP, [A]: AGENT_CONTEXT, [R]: RESEARCH };
const LOOP = { name: 'mason', constitution: P, skills: [L, A] };

const contractFor = (tree: Record<string, string>) => contract(LOOP, io(tree), ['roster', 'ad_hoc']);

/** A settled receipt for a launch that carried `supplied`. Stated rather than
 *  written to a state directory: the join takes its receipts injected, so the
 *  history under test is visible in the case. */
function receipt(opts: {
  supplied: { path: string; text: string | null }[];
  recorded?: StartupReceipt['required_context'];
  settled?: Partial<NonNullable<StartupReceipt['settled']>> | false;
}): StartupReceipt {
  const sources: StartupReceipt['sources'] = opts.supplied.map((s, order) => ({
    order, path: s.path, role: order === 0 ? 'constitution' : 'skill', claim: 'supplied',
    channel: '--append-system-prompt-file', inclusion_reason: 'roster', state: 'read',
    content: s.text === null
      ? { sha256: null, bytes: 0, retention: 'not_retained', reason: 'over the ceiling' }
      : { sha256: sha(s.text), bytes: Buffer.byteLength(s.text), retention: 'retained' },
  }));
  return {
    schema: 'helmo.startup-context.v1', format: 1,
    id: 'dev.rev:mason:rev:mason:1:1', installation: 'dev.rev', seat: 'mason',
    launch_id: 'rev:mason:1:1', recorded_at: '2026-11-01T00:00:00.000Z',
    runtime: 'claude', provider: 'claude', model: 'claude-opus-5', cwd: '/repo/agents/mason',
    association: { ticket_id: null, basis: 'none', detail: 'none' },
    versions: { rev_release: null, rev_commit: null, rev_dirty: null, adapter: 'claude', adapter_route: 'route', host_cli_version: null },
    ...(opts.recorded ? { required_context: opts.recorded } : {}),
    sources,
    composed: { sha256: 'abc', bytes: 10, channel: '--append-system-prompt-file', reconstructable: true },
    iteration_prompt: { sha256: null, bytes: 0, retention: 'not_retained', channel: '-p' },
    repos: [], tools: { channel: 'none', servers: [], excluded: 'none' }, unknowns: [],
    recording: { state: 'complete', errors: [] },
    ...(opts.settled === false ? {} : {
      settled: {
        at: '2026-11-01T01:00:00.000Z', outcome: 'ok',
        started_at: '2026-11-01T00:00:01.000Z', ended_at: '2026-11-01T01:00:00.000Z',
        provider_session_id: 'sid', provider_session_id_state: 'observed',
        host: { record: '/host.jsonl', cli_version: '2.1.300', cwd: '/repo/agents/mason', retained_prompt_bytes: 100 },
        supplied_confirmed: true, confirmation: 'the host retained the exact bytes',
        ...opts.settled,
      },
    }),
  };
}

/** The required set as the real launcher composes it: constitution, the
 *  required directive's body, and the chapter its index names. The conditional
 *  read is deliberately NOT composed. */
const DELIVERED = [{ path: P, text: PROFILE }, { path: L, text: LEADERSHIP }, { path: A, text: AGENT_CONTEXT }];

describe('a run that received what the contract required', () => {
  it('confirms delivery against the launch\'s own recorded contract', () => {
    const c = contractFor(TREE);
    const e = contractEvidence(c, 'mason', [receipt({ supplied: DELIVERED, recorded: recordContract(c, 'roster') })]);

    expect(e.policy.state).toBe('matched');
    expect(e.policy.recorded_version).toBe(c.version);
    expect(e.delivery.state).toBe('confirmed');
    expect(e.delivery.basis).toBe('recorded');
    expect(e.launch?.id).toBe('rev:mason:1:1');
    expect(e.stale).toBeNull();
    // Only the required items, so the conditional read is not reported as a
    // body the launch failed to carry.
    expect(e.items.map((i) => i.rel)).toEqual(['doctrine/leadership.md', 'doctrine/agent-context.md']);
    expect(e.items.every((i) => i.state === 'same_bytes')).toBe(true);
  });

  it('does not let a tidy per-item comparison outvote the host\'s own contradiction', () => {
    const c = contractFor(TREE);
    const e = contractEvidence(c, 'mason', [receipt({
      supplied: DELIVERED, recorded: recordContract(c, 'roster'),
      settled: { supplied_confirmed: false, confirmation: 'the retained prompt does not contain the recorded composition' },
    })]);

    // Every item matches, and the verdict is still a contradiction: the
    // receipt's own bytes agree with themselves by construction, and only the
    // host record can say what the session was actually handed.
    expect(e.items.every((i) => i.state === 'same_bytes')).toBe(true);
    expect(e.delivery.state).toBe('contradicted');
    expect(e.delivery.detail).toContain('does not contain the recorded composition');
  });

  it('reports unconfirmed, not confirmed, when the host retained no prompt', () => {
    const c = contractFor(TREE);
    const e = contractEvidence(c, 'mason', [receipt({
      supplied: DELIVERED, recorded: recordContract(c, 'roster'),
      settled: { supplied_confirmed: null, confirmation: 'this host CLI retains no prompt' },
    })]);
    expect(e.delivery.state).toBe('unconfirmed');
    expect(e.delivery.supplied_confirmed).toBeNull();
  });
});

describe('the H-3896 shape, read back from a receipt', () => {
  it('contradicts delivery when a required body was not in the composition', () => {
    const c = contractFor(TREE);
    // The incident exactly: the profile requires the body, the launch composed
    // only the constitution, and nothing went red at the time.
    const e = contractEvidence(c, 'mason', [receipt({
      supplied: [{ path: P, text: PROFILE }], recorded: recordContract(c, 'roster'),
    })]);

    expect(e.delivery.state).toBe('contradicted');
    expect(e.items.filter((i) => i.state === 'not_supplied').map((i) => i.rel))
      .toEqual(['doctrine/leadership.md', 'doctrine/agent-context.md']);
    expect(e.items[0]!.detail).toContain('did not carry it');
  });

  it("says a pre-contract launch may predate its own fix, so the finding is not read as a live defect", () => {
    // ward on this installation, 2026-11-02: the roster names both bodies
    // today and the contract refuses nothing, but ward's newest settled
    // launch is from before that fix and carried neither. The finding is true
    // and the seat is not currently broken, and a reader must be able to tell
    // those apart from this one block.
    const c = contractFor(TREE);
    const e = contractEvidence(c, 'mason', [receipt({ supplied: [{ path: P, text: PROFILE }] })]);

    expect(e.delivery.state).toBe('contradicted');
    expect(e.delivery.basis).toBe('current');
    expect(e.delivery.detail).toContain('since been corrected');
    expect(e.delivery.detail).toContain('keeps its pre-fix evidence');
  });
});

describe('policy that moved since the launch', () => {
  it('reads mismatched and names the file that was edited, with delivery still confirmed', () => {
    const before = contractFor(TREE);
    const r = receipt({ supplied: DELIVERED, recorded: recordContract(before, 'roster') });
    // A chapter is edited after the launch. The launch is unaffected: it
    // carried what its own contract named.
    const after = contractFor({ ...TREE, [A]: '# Agent context\n\nA new rule.\n' });

    const e = contractEvidence(after, 'mason', [r]);
    expect(e.policy.state).toBe('mismatched');
    expect(e.policy.recorded_version).toBe(before.version);
    expect(e.current_version).toBe(after.version);
    expect(e.policy.detail).toContain('doctrine/agent-context.md was edited');
    // The distinction the two axes exist for: a doctrine edit is not a
    // delivery failure, and must never be reported as one.
    expect(e.delivery.state).toBe('confirmed');
  });

  it('names a newly declared requirement the launch could not have carried', () => {
    const before = contractFor(TREE);
    const r = receipt({ supplied: DELIVERED, recorded: recordContract(before, 'roster') });
    const after = contractFor({
      ...TREE,
      [L]: '# Leadership\n\n## Chapters\n\n- [agent-context.md](agent-context.md) — sizing.\n- [new.md](new.md) — added later.\n',
      '/repo/doctrine/new.md': '# New\n',
    });

    const e = contractEvidence(after, 'mason', [r]);
    expect(e.policy.state).toBe('mismatched');
    expect(e.policy.detail).toContain('doctrine/new.md is newly declared');
  });
});

describe('a launch that recorded no contract', () => {
  it('reads policy unknown and says the delivery finding rests on today\'s derivation', () => {
    const c = contractFor(TREE);
    const e = contractEvidence(c, 'mason', [receipt({ supplied: DELIVERED })]);

    // The state that must never be confused with a match: the launch simply
    // does not say which policy it was under.
    expect(e.policy.state).toBe('unknown');
    expect(e.policy.recorded_version).toBeNull();
    expect(e.delivery.basis).toBe('current');
    expect(e.delivery.state).toBe('confirmed');
    expect(e.delivery.detail).toContain('never recorded');
  });

  it('calls an edited body drift rather than a failed delivery', () => {
    // Pre-contract receipt, and a doctrine file edited since. There is no
    // recorded reading to compare against, so the honest finding is that the
    // bytes differ — not that the launch missed a requirement.
    const r = receipt({ supplied: DELIVERED });
    const after = contractFor({ ...TREE, [A]: '# Agent context\n\nEdited.\n' });

    const e = contractEvidence(after, 'mason', [r]);
    expect(e.policy.state).toBe('unknown');
    expect(e.delivery.state).toBe('unconfirmed');
    expect(e.items.find((i) => i.rel === 'doctrine/agent-context.md')!.state).toBe('different_bytes');
    expect(e.delivery.detail).toContain('moved on since this launch');
  });

  it('cannot compare a body whose bytes the launch did not retain', () => {
    const c = contractFor(TREE);
    const e = contractEvidence(c, 'mason', [receipt({
      supplied: [{ path: P, text: PROFILE }, { path: L, text: LEADERSHIP }, { path: A, text: null }],
    })]);
    expect(e.items.find((i) => i.rel === 'doctrine/agent-context.md')!.state).toBe('unretained');
    expect(e.delivery.state).toBe('unconfirmed');
  });
});

describe('when there is nothing to join to', () => {
  it('is stale for a seat with no receipts at all', () => {
    const e = contractEvidence(contractFor(TREE), 'mason', []);
    expect(e.stale).toContain('No startup receipt exists');
    expect(e.policy.state).toBe('unknown');
    expect(e.delivery.state).toBe('unconfirmed');
    expect(e.launch).toBeNull();
    expect(e.items).toEqual([]);
  });

  it('is stale when the only receipt is an unsettled launch — the session doing the reading', () => {
    // H-3911: a seat reading its own evidence IS the latest row, and an
    // in-flight launch has no host record. Reporting it would answer about
    // the asking session, which can never be settled from inside itself.
    const e = contractEvidence(contractFor(TREE), 'mason', [receipt({ supplied: DELIVERED, settled: false })]);
    expect(e.stale).toContain('none of them settled');
    expect(e.launch).toBeNull();
  });

  it('skips an unsettled launch in favour of the settled one behind it', () => {
    const c = contractFor(TREE);
    const inflight = { ...receipt({ supplied: DELIVERED, settled: false }), launch_id: 'rev:mason:2:1', recorded_at: '2026-11-02T00:00:00.000Z' };
    const done = receipt({ supplied: DELIVERED, recorded: recordContract(c, 'roster') });
    // Newest first, as seatReceipts orders them.
    const e = contractEvidence(c, 'mason', [inflight, done]);
    expect(e.launch?.id).toBe('rev:mason:1:1');
    expect(e.delivery.state).toBe('confirmed');
  });
});

describe('an underivable contract', () => {
  it('does not read as a seat that required nothing', () => {
    // Nothing answers to the constitution, so there is no contract at all.
    const c = contract(LOOP, io({}), ['roster']);
    expect(c.unknown).not.toBeNull();
    const e = contractEvidence(c, 'mason', [receipt({ supplied: DELIVERED })]);
    // No required items means no per-item failure can be found, and the host
    // confirmed the composition — so an unguarded join reports `confirmed`
    // for a seat whose requirements nobody knows. It must not.
    expect(e.items).toEqual([]);
    expect(e.current_version).toBe(c.version);
    expect(e.delivery.state).toBe('unconfirmed');
    expect(e.policy.state).toBe('unknown');
    expect(e.delivery.detail).toContain('cannot be derived');
    // And it is not stale: there IS a settled launch, it just cannot be judged.
    expect(e.stale).toBeNull();
    expect(e.launch).not.toBeNull();
  });
});
