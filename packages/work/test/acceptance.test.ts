import { describe, expect, it } from 'vitest';
import { projectAcceptance } from '../src/acceptance.js';
import { Store } from '../src/store.js';
import { Actor } from '../src/types.js';

const builder: Actor = { name: 'mason', kind: 'agent', model: 'gpt-5.6-sol', version: 'codex-cli 0.153.2', session: 'rev:mason' };
const proof: Actor = { name: 'sample-reviewer-a', kind: 'agent', model: 'gpt-6-astra', version: 'rev 0.4', session: 'rev:sample-reviewer-a' };
const sha = (digit: string) => `helmo@${digit.repeat(40)}`;

function ticket(s: Store, type = 'build') {
  return s.createTicket(builder, {
    title: 'Ship the acceptance gate',
    body: 'Add an independent product acceptance record bound to immutable source.',
    workstream: 'helmo-dev',
    type,
    status: 'in_progress',
  });
}

function complete(s: Store, id: string, ref = sha('a'), author = builder.name) {
  return s.recordProductCompletion(builder, {
    ticket_id: id,
    artifacts: [{ ref, author }],
    note: 'This exact source is ready for review.',
  });
}

describe('explicit product acceptance', () => {
  it('lets a non-author review the current completion without taking the builder\'s claim', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    const pending = complete(s, t.id);
    const refs = pending.completion!.artifacts.map((artifact) => artifact.ref);

    expect(() => s.updateTicket(proof, {
      ticket_id: t.id,
      note: 'Trying to take the builder\'s held ticket.',
      status: 'in_progress',
    })).toThrow(/held by "mason"/);
    expect(s.recordAcceptanceVerdict(proof, {
      ticket_id: t.id,
      refs,
      verdict: 'pass',
      note: 'The current completed source passes independently.',
    })).toMatchObject({ state: 'accepted', reason: 'independently_accepted' });
    expect(s.getTicket(t.id)).toMatchObject({ status: 'in_progress', assignee: 'mason' });
  });

  it('accepts only a non-author verdict against the exact completed refs', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    expect(complete(s, t.id)).toMatchObject({ state: 'pending', reason: 'missing_verdict' });
    const accepted = s.recordAcceptanceVerdict(proof, {
      ticket_id: t.id,
      refs: [sha('a')],
      verdict: 'pass',
      note: 'The acceptance suite passes against this source.',
    });
    expect(accepted).toMatchObject({
      state: 'accepted',
      reason: 'independently_accepted',
      verdict: { actor: proof, refs: [sha('a')], verdict: 'pass' },
    });
    expect(s.productAcceptance(t.id, [sha('a')]).state).toBe('accepted');
    expect(s.productAcceptance(t.id, [sha('b')])).toMatchObject({ state: 'pending', reason: 'stale_verdict' });
  });

  it('does not accept a completion with no verdict', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    complete(s, t.id);
    expect(s.productAcceptance(t.id)).toMatchObject({ state: 'pending', reason: 'missing_verdict', verdict: null });
  });

  it('rejects self-certification by the completion recorder even when the declared author is someone else', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    complete(s, t.id, sha('a'), 'pair-author');
    expect(() => s.recordAcceptanceVerdict(builder, {
      ticket_id: t.id,
      refs: [sha('a')],
      verdict: 'pass',
      note: 'I declare my own remediation passed.',
    })).toThrow(/cannot accept/);
    expect(s.productAcceptance(t.id)).toMatchObject({ state: 'pending', reason: 'missing_verdict' });
  });

  it('rejects a reviewer named as an artifact author', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    complete(s, t.id, sha('a'), proof.name);
    expect(() => s.recordAcceptanceVerdict(proof, {
      ticket_id: t.id,
      refs: [sha('a')],
      verdict: 'pass',
      note: 'Reviewing my own commit.',
    })).toThrow(/cannot accept/);
  });

  it('records FAIL, then makes it stale when remediation is handed back', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    complete(s, t.id);
    expect(s.recordAcceptanceVerdict(proof, {
      ticket_id: t.id,
      refs: [sha('a')],
      verdict: 'fail',
      note: 'The negative case still prints green.',
    })).toMatchObject({ state: 'failed', reason: 'review_failed' });

    complete(s, t.id, sha('b'));
    expect(s.productAcceptance(t.id)).toMatchObject({ state: 'pending', reason: 'stale_verdict', verdict: null });
    expect(() => s.recordAcceptanceVerdict(proof, {
      ticket_id: t.id,
      refs: [sha('a')],
      verdict: 'pass',
      note: 'This was the old source.',
    })).toThrow(/do not match/);
    expect(s.recordAcceptanceVerdict(proof, {
      ticket_id: t.id,
      refs: [sha('b')],
      verdict: 'pass',
      note: 'The remediated source passes.',
    }).state).toBe('accepted');
  });

  // A later pass by a different reviewer must not erase a standing failure.
  describe('the verdict set', () => {
    const reviewerB: Actor = { name: 'sample-reviewer-b', kind: 'agent', model: 'gpt-6-astra', version: 'rev 0.4', session: 'rev:sample-reviewer-b' };

    function verdict(s: Store, id: string, actor: Actor, v: 'pass' | 'fail', ref = sha('a')) {
      return s.recordAcceptanceVerdict(actor, { ticket_id: id, refs: [ref], verdict: v, note: `Reviewed: ${v}.` });
    }

    it('keeps a FAIL standing under a later PASS from another reviewer', () => {
      const s = new Store(':memory:');
      const t = ticket(s);
      complete(s, t.id);
      verdict(s, t.id, proof, 'fail');
      const after = verdict(s, t.id, reviewerB, 'pass');
      expect(after).toMatchObject({ state: 'failed', reason: 'contested' });
      expect(after.verdict).toMatchObject({ actor: proof, verdict: 'fail' });
      expect(after.verdicts.map((v) => [v.actor.name, v.verdict])).toEqual([['sample-reviewer-a', 'fail'], ['sample-reviewer-b', 'pass']]);
    });

    it('reports the same disagreement the same way whichever order it arrives in', () => {
      const s = new Store(':memory:');
      const t = ticket(s);
      complete(s, t.id);
      verdict(s, t.id, reviewerB, 'pass');
      expect(verdict(s, t.id, proof, 'fail')).toMatchObject({ state: 'failed', reason: 'contested' });
    });

    it('separates reviewers who agree it failed from reviewers who disagree', () => {
      const s = new Store(':memory:');
      const t = ticket(s);
      complete(s, t.id);
      verdict(s, t.id, proof, 'fail');
      expect(verdict(s, t.id, reviewerB, 'fail')).toMatchObject({ state: 'failed', reason: 'review_failed' });
    });

    it('lets a reviewer correct their own verdict without anyone overwriting anyone else', () => {
      const s = new Store(':memory:');
      const t = ticket(s);
      complete(s, t.id);
      verdict(s, t.id, proof, 'fail');
      const corrected = verdict(s, t.id, proof, 'pass');
      expect(corrected).toMatchObject({ state: 'accepted', reason: 'independently_accepted' });
      // The superseded opinion is still reported; it is only no longer theirs.
      expect(corrected.verdicts).toHaveLength(2);
      expect(corrected.verdict).toMatchObject({ verdict: 'pass' });
    });

    it('clears a standing FAIL only with a new completion, never with a later PASS', () => {
      const s = new Store(':memory:');
      const t = ticket(s);
      complete(s, t.id);
      verdict(s, t.id, proof, 'fail');
      expect(verdict(s, t.id, reviewerB, 'pass').state).toBe('failed');
      complete(s, t.id, sha('b'));
      expect(s.productAcceptance(t.id)).toMatchObject({ state: 'pending', reason: 'stale_verdict', verdicts: [] });
      expect(verdict(s, t.id, proof, 'pass', sha('b'))).toMatchObject({ state: 'accepted', verdicts: [{ refs: [sha('b')] }] });
    });

    it('keeps one qualifying PASS sufficient — no quorum was introduced here', () => {
      const s = new Store(':memory:');
      const t = ticket(s);
      complete(s, t.id);
      expect(verdict(s, t.id, proof, 'pass')).toMatchObject({ state: 'accepted', reason: 'independently_accepted' });
    });

    it('still accepts a second reviewer at the door, so disagreement is never destroyed on write', () => {
      const s = new Store(':memory:');
      const t = ticket(s);
      complete(s, t.id);
      verdict(s, t.id, proof, 'pass');
      expect(() => verdict(s, t.id, reviewerB, 'fail')).not.toThrow();
      expect(s.getEvents(t.id).filter((e) => e.event_type === 'acceptance_verdict')).toHaveLength(2);
    });

    it('reports no verdicts where there is nothing that qualifies', () => {
      const s = new Store(':memory:');
      const t = ticket(s);
      complete(s, t.id);
      expect(s.productAcceptance(t.id).verdicts).toEqual([]);
    });
  });

  it('requires full immutable commit refs and survives event-log rebuild', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    expect(() => complete(s, t.id, 'helmo@abc1234')).toThrow(/not immutable/);
    complete(s, t.id);
    s.recordAcceptanceVerdict(proof, { ticket_id: t.id, refs: [sha('a')], verdict: 'pass', note: 'Passed.' });
    const before = s.productAcceptance(t.id);
    s.rebuild();
    expect(s.productAcceptance(t.id)).toEqual(before);
  });

  it('leaves ordinary review closure valid and can attach acceptance to terminal history', () => {
    const s = new Store(':memory:');
    const t = ticket(s, 'review');
    s.updateTicket(builder, {
      ticket_id: t.id,
      status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' },
      note: 'The documentation review is complete.',
      evidence: [{ kind: 'file', ref: '/tmp/review.txt' }],
    });
    expect(s.productAcceptance(t.id)).toMatchObject({ state: 'not_requested', reason: 'no_completion' });
    expect(() => s.updateTicket(builder, { ticket_id: t.id, note: 'reopen it', status: 'open' })).toThrow(/terminal/);
    expect(() => complete(s, t.id)).not.toThrow();
    expect(s.getTicket(t.id).status).toBe('done');
  });
});

// A completion can hold a commit even when its ticket is already done and
// its ID is absent from the commit message.
describe('acceptance holds asked by commit', () => {
  const reviewer: Actor = { name: 'sample-reviewer-b', kind: 'agent', model: 'gpt-6-astra', version: 'rev 0.4', session: 'rev:sample-reviewer-b' };

  function offer(s: Store, refs: string[], author = builder.name) {
    const t = ticket(s);
    s.recordProductCompletion(builder, {
      ticket_id: t.id,
      artifacts: refs.map((ref) => ({ ref, author })),
      note: 'This exact source is ready for review.',
    });
    return t.id;
  }

  function pass(s: Store, id: string, refs: string[]) {
    s.recordAcceptanceVerdict(reviewer, { ticket_id: id, refs, verdict: 'pass', note: 'Reviewed and cleared.' });
  }

  it('finds the pending hold on a done ticket, which is the case no enumeration reached', () => {
    const s = new Store(':memory:');
    const id = offer(s, [sha('a')]);
    s.updateTicket(builder, { ticket_id: id, status: 'done', completion_account: { category: 'maintenance', summary: 'Closed by a test fixture.' }, note: 'Landed; awaiting the security read.', evidence: [{ kind: 'commit', ref: sha('a') }] });

    expect(s.unresolvedCompletions({ repo: 'helmo' })).toEqual([
      { ticket_id: id, state: 'pending', reason: 'missing_verdict', refs: [sha('a')], completion_seq: expect.any(Number) },
    ]);
    expect(s.getTicket(id).status).toBe('done');
  });

  it('agrees with the per-ticket read on every ticket it returns, and drops the cleared one', () => {
    const s = new Store(':memory:');
    const held = offer(s, [sha('a')]);
    const cleared = offer(s, [sha('b')]);
    pass(s, cleared, [sha('b')]);

    const holds = s.unresolvedCompletions({ repo: 'helmo' });
    expect(holds.map((h) => h.ticket_id)).toEqual([held]);
    for (const hold of holds) {
      const perTicket = s.productAcceptance(hold.ticket_id);
      expect(hold.state).toBe(perTicket.state);
      expect(hold.reason).toBe(perTicket.reason);
    }
    expect(s.productAcceptance(cleared).state).toBe('accepted');
  });

  it('reports a FAIL as failed, so a gate reading state alone still holds', () => {
    const s = new Store(':memory:');
    const id = offer(s, [sha('c')]);
    s.recordAcceptanceVerdict(reviewer, { ticket_id: id, refs: [sha('c')], verdict: 'fail', note: 'The guard cannot fire.' });

    expect(s.unresolvedCompletions({ refs: [sha('c')] })).toMatchObject([{ ticket_id: id, state: 'failed', reason: 'review_failed' }]);
  });

  it('holds only what the CURRENT completion names, because a verdict answers the latest offer', () => {
    const s = new Store(':memory:');
    const id = offer(s, [sha('d')]);
    s.recordProductCompletion(builder, {
      ticket_id: id,
      artifacts: [{ ref: sha('e'), author: builder.name }],
      note: 'The remediation replaces it; review this instead.',
    });

    expect(s.unresolvedCompletions({ refs: [sha('d')] })).toEqual([]);
    expect(s.unresolvedCompletions({ refs: [sha('e')] })).toMatchObject([{ ticket_id: id, refs: [sha('e')] }]);
  });

  it('returns only the refs that were asked about, not the rest of the manifest', () => {
    const s = new Store(':memory:');
    const id = offer(s, [sha('a'), sha('b')]);

    expect(s.unresolvedCompletions({ refs: [sha('b')] })).toMatchObject([{ ticket_id: id, refs: [sha('b')] }]);
    expect(s.unresolvedCompletions({ repo: 'helmo' })).toMatchObject([{ ticket_id: id, refs: [sha('a'), sha('b')] }]);
  });

  it('matches a repo name as an exact prefix, never as a pattern', () => {
    const s = new Store(':memory:');
    // `helmo` must not answer for `helmo-roadmap`, and an underscore in a repo
    // name must not stand for any character — which is what a LIKE would make it.
    const work = offer(s, [`helmo@${'1'.repeat(40)}`]);
    offer(s, [`helmo-roadmap@${'2'.repeat(40)}`]);
    const underscored = offer(s, [`a_c@${'3'.repeat(40)}`]);
    offer(s, [`abc@${'4'.repeat(40)}`]);

    expect(s.unresolvedCompletions({ repo: 'helmo' }).map((h) => h.ticket_id)).toEqual([work]);
    expect(s.unresolvedCompletions({ repo: 'a_c' }).map((h) => h.ticket_id)).toEqual([underscored]);
  });

  it('says nothing is held when nothing was ever offered for those commits', () => {
    const s = new Store(':memory:');
    ticket(s); // a live ticket with no completion at all
    offer(s, [sha('a')]);

    expect(s.unresolvedCompletions({ repo: 'sample' })).toEqual([]);
    expect(s.unresolvedCompletions({ refs: [sha('f')] })).toEqual([]);
  });

  it('refuses a question with no single answer rather than guessing which one was meant', () => {
    const s = new Store(':memory:');
    expect(() => s.unresolvedCompletions({ repo: 'helmo', refs: [sha('a')] })).toThrow(/not both/);
    expect(() => s.unresolvedCompletions({})).toThrow(/Say what to ask about/);
    expect(() => s.unresolvedCompletions({ repo: '' })).toThrow(/requires its name/);
    expect(() => s.unresolvedCompletions({ repo: `helmo@${'a'.repeat(40)}` })).toThrow(/is not a repo name/);
    expect(() => s.unresolvedCompletions({ refs: ['helmo@abc1234'] })).toThrow(/not immutable/);
    expect(() => s.unresolvedCompletions({ refs: [] })).toThrow(/Say what to ask about/);
  });
});

// The holds query alone cannot distinguish accepted from never offered.
// Coverage identifies the completions and standing verdicts for each ref.
describe('acceptance coverage: who has judged a commit', () => {
  const reviewerB: Actor = { name: 'sample-reviewer-b', kind: 'agent', model: 'gpt-6-astra', version: 'rev 0.4', session: 'rev:sample-reviewer-b' };

  function offer(s: Store, refs: string[], author = builder.name) {
    const t = ticket(s);
    s.recordProductCompletion(builder, {
      ticket_id: t.id,
      artifacts: refs.map((ref) => ({ ref, author })),
      note: 'This exact source is ready for review.',
    });
    return t.id;
  }

  function pass(s: Store, id: string, refs: string[], who: Actor) {
    s.recordAcceptanceVerdict(who, { ticket_id: id, refs, verdict: 'pass', note: 'Reviewed and cleared.' });
  }

  it('tells one reviewer having passed apart from nobody having been asked — which the holds read cannot', () => {
    const s = new Store(':memory:');
    const id = offer(s, [sha('a')], 'someone-else');
    pass(s, id, [sha('a')], proof);

    // The defect, stated: both commits read identically to the gate's hold read.
    expect(s.unresolvedCompletions({ refs: [sha('a')] })).toEqual([]);
    expect(s.unresolvedCompletions({ refs: [sha('9')] })).toEqual([]);

    const [reviewed, never] = s.acceptanceCoverage([sha('a'), sha('9')]);
    expect(reviewed).toEqual({
      ref: sha('a'),
      completions: [{
        ticket_id: id,
        state: 'accepted',
        reason: 'independently_accepted',
        completion_seq: expect.any(Number),
        reviewers: [{ name: 'sample-reviewer-a', verdict: 'pass', seq: expect.any(Number) }],
      }],
      superseded: [],
    });
    expect(never).toEqual({ ref: sha('9'), completions: [], superseded: [] });
  });

  it('reports each reviewer once, as their own standing verdict, and both sides of a disagreement', () => {
    const s = new Store(':memory:');
    const id = offer(s, [sha('b')], 'someone-else');
    s.recordAcceptanceVerdict(proof, { ticket_id: id, refs: [sha('b')], verdict: 'fail', note: 'The guard cannot fire.' });
    pass(s, id, [sha('b')], proof); // the same reviewer, changing their mind
    s.recordAcceptanceVerdict(reviewerB, { ticket_id: id, refs: [sha('b')], verdict: 'fail', note: 'A secret rides in the history.' });

    const [row] = s.acceptanceCoverage([sha('b')]);
    expect(row.completions[0]!.reviewers).toEqual([
      { name: 'sample-reviewer-a', verdict: 'pass', seq: expect.any(Number) },
      { name: 'sample-reviewer-b', verdict: 'fail', seq: expect.any(Number) },
    ]);
    // Only the latest verdict per reviewer is included. A standing failure still governs.
    expect(row.completions[0]!.state).toBe('failed');
    expect(s.productAcceptance(id).reason).toBe('contested');
  });

  it('carries a pending completion too, so an unanswered offer is coverage of a kind', () => {
    const s = new Store(':memory:');
    const id = offer(s, [sha('c')]);

    expect(s.acceptanceCoverage([sha('c')])).toMatchObject([
      { ref: sha('c'), completions: [{ ticket_id: id, state: 'pending', reason: 'missing_verdict', reviewers: [] }] },
    ]);
  });

  it('counts only the standing offer as coverage, and says the dropped commit was once offered', () => {
    const s = new Store(':memory:');
    const id = offer(s, [sha('d')]);
    s.recordProductCompletion(builder, {
      ticket_id: id,
      artifacts: [{ ref: sha('e'), author: builder.name }],
      note: 'The remediation replaces it; review this instead.',
    });

    const [dropped, standing] = s.acceptanceCoverage([sha('d'), sha('e')]);
    expect(dropped).toEqual({ ref: sha('d'), completions: [], superseded: [id] });
    expect(standing.completions.map((c) => c.ticket_id)).toEqual([id]);
    expect(standing.superseded).toEqual([]);
  });

  it('gathers every ticket that offered one commit, oldest offer first', () => {
    const s = new Store(':memory:');
    const first = offer(s, [sha('f')], 'someone-else');
    const second = offer(s, [sha('f'), sha('8')], 'someone-else');
    pass(s, first, [sha('f')], proof);

    const [row] = s.acceptanceCoverage([sha('f')]);
    expect(row.completions.map((c) => [c.ticket_id, c.state])).toEqual([[first, 'accepted'], [second, 'pending']]);
  });

  it('answers about exactly the commits it was asked about, and refuses an unanswerable question', () => {
    const s = new Store(':memory:');
    offer(s, [sha('a'), sha('b')]);

    expect(s.acceptanceCoverage([sha('a')]).map((r) => r.ref)).toEqual([sha('a')]);
    expect(() => s.acceptanceCoverage([])).toThrow(/Say which commits/);
    expect(() => s.acceptanceCoverage(['helmo@abc1234'])).toThrow(/not immutable/);
  });
});

describe("the owner's own assurance, where the independent review was retired", () => {
  const reviewerB: Actor = { name: 'sample-reviewer-b', kind: 'agent', model: 'gpt-6-astra', version: 'rev 0.4', session: 'rev:sample-reviewer-b' };
  const assurance = {
    checks: [
      'Sample suite passed on the recorded candidate.',
      'scan.mjs clean on the complete outgoing range; no cleared baseline applied.',
    ],
    direction: {
      decided_by: 'Operator Example',
      source: 'H-42@example.work',
      quote: 'The independent review requirement is retired for this sample release.',
    },
  };

  function assure(s: Store, id: string, refs: string[], owner_assurance: unknown = assurance) {
    return s.recordProductCompletion(builder, {
      ticket_id: id,
      artifacts: refs.map((ref) => ({ ref, author: builder.name })),
      note: 'Complete, checked, and nobody independent is operating to judge it.',
      owner_assurance: owner_assurance as typeof assurance,
    });
  }

  it('reads as its own state and never as accepted, so an existing gate still refuses it', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    const a = assure(s, t.id, [sha('a')]);

    expect(a).toMatchObject({ state: 'owner_assured', reason: 'owner_assured', verdict: null, verdicts: [] });
    expect(a.state).not.toBe('accepted');
    expect(a.completion!.owner_assurance).toEqual(assurance);
    // The whole point of the separate state: the one condition every reader
    // written before this existed is keyed on.
    expect(s.productAcceptance(t.id).state === 'accepted').toBe(false);
  });

  it('is not a hold — nobody is waiting on a verdict — and coverage says it carries no reviewer', () => {
    const s = new Store(':memory:');
    const assured = ticket(s);
    assure(s, assured.id, [sha('a')]);
    const bare = ticket(s);
    complete(s, bare.id, sha('b'));

    expect(s.unresolvedCompletions({ repo: 'helmo' }).map((h) => h.ticket_id)).toEqual([bare.id]);
    const [row] = s.acceptanceCoverage([sha('a')]);
    expect(row.completions).toEqual([{
      ticket_id: assured.id,
      state: 'owner_assured',
      reason: 'owner_assured',
      completion_seq: expect.any(Number),
      reviewers: [],
    }]);
  });

  it('assures the refs it was recorded on and no others', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    assure(s, t.id, [sha('a')]);

    expect(s.productAcceptance(t.id, [sha('a')])).toMatchObject({ state: 'owner_assured' });
    expect(s.productAcceptance(t.id, [sha('a'), sha('b')])).toMatchObject({ state: 'pending', reason: 'stale_verdict' });
  });

  it('yields to a review: a verdict against the completion takes the decision off the owner', () => {
    const s = new Store(':memory:');
    const failed = ticket(s);
    assure(s, failed.id, [sha('a')]);
    s.recordAcceptanceVerdict(reviewerB, { ticket_id: failed.id, refs: [sha('a')], verdict: 'fail', note: 'A secret is reachable from this range.' });
    expect(s.productAcceptance(failed.id)).toMatchObject({ state: 'failed', reason: 'review_failed' });

    const passed = ticket(s);
    assure(s, passed.id, [sha('b')]);
    s.recordAcceptanceVerdict(reviewerB, { ticket_id: passed.id, refs: [sha('b')], verdict: 'pass', note: 'Reviewed and cleared.' });
    // Independent review is strictly better than an assurance, and says so.
    expect(s.productAcceptance(passed.id)).toMatchObject({ state: 'accepted', reason: 'independently_accepted' });
  });

  it("keeps the author's own PASS refused at the door, assurance or not", () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    assure(s, t.id, [sha('a')]);
    expect(() => s.recordAcceptanceVerdict(builder, { ticket_id: t.id, refs: [sha('a')], verdict: 'pass', note: 'Passing my own work.' }))
      .toThrow(/cannot accept it/);
    expect(s.productAcceptance(t.id)).toMatchObject({ state: 'owner_assured' });
  });

  it('stands down for a verdict that did not qualify, in the rebuilt log where one can exist', () => {
    // Both non-qualifying shapes are refused at the door, so this pairing is
    // reachable only through a log written before those refusals or rebuilt
    // from one — which is why `qualifies` is re-checked in the projection at
    // all. The assurance answers the gap where NOBODY judged the offer; a
    // verdict that exists and does not count is not that gap, and reporting
    // why it does not count refuses more than an assurance would.
    const actor: Actor = builder;
    const events = [
      { seq: 1, ts: '2026-11-04T00:00:00.000Z', ticket_id: 'H-1', event_type: 'product_completed', actor, payload: { artifacts: [{ ref: sha('a'), author: 'mason' }], note: 'Offered.', owner_assurance: assurance } },
      { seq: 2, ts: '2026-11-04T00:01:00.000Z', ticket_id: 'H-1', event_type: 'acceptance_verdict', actor: reviewerB, payload: { refs: [sha('b')], verdict: 'fail', note: 'Named the wrong range.' } },
    ] as unknown as Parameters<typeof projectAcceptance>[0];

    expect(projectAcceptance(events)).toMatchObject({ state: 'pending', reason: 'stale_verdict' });
    expect(projectAcceptance([events[0]])).toMatchObject({ state: 'owner_assured', reason: 'owner_assured' });
  });

  it('is superseded with its completion: a new offer needs its own assurance', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    assure(s, t.id, [sha('a')]);
    complete(s, t.id, sha('b'));

    expect(s.productAcceptance(t.id)).toMatchObject({ state: 'pending', reason: 'missing_verdict' });
    expect(s.productAcceptance(t.id).completion!.owner_assurance).toBeUndefined();
  });

  it('is refused whole when any field is missing, so an absent one never reads as unstated', () => {
    const s = new Store(':memory:');
    const t = ticket(s);

    expect(() => assure(s, t.id, [sha('a')], { direction: assurance.direction })).toThrow(/checks is required/);
    expect(() => assure(s, t.id, [sha('a')], { checks: [], direction: assurance.direction })).toThrow(/checks is required/);
    expect(() => assure(s, t.id, [sha('a')], { checks: ['tests'], direction: assurance.direction })).toThrow(/is one word/);
    expect(() => assure(s, t.id, [sha('a')], { checks: assurance.checks })).toThrow(/direction is required/);
    for (const field of ['decided_by', 'source', 'quote'] as const) {
      const direction = { ...assurance.direction, [field]: '  ' };
      expect(() => assure(s, t.id, [sha('a')], { checks: assurance.checks, direction })).toThrow(new RegExp(`direction.${field} is required`));
    }
    expect(() => assure(s, t.id, [sha('a')], 'cleared')).toThrow(/must be an object/);
    // Nothing was written by any of those refusals.
    expect(s.productAcceptance(t.id)).toMatchObject({ state: 'not_requested', reason: 'no_completion' });
  });

  it('leaves an ordinary completion exactly as it was', () => {
    const s = new Store(':memory:');
    const t = ticket(s);
    const pending = complete(s, t.id);

    expect(pending).toMatchObject({ state: 'pending', reason: 'missing_verdict' });
    expect(pending.completion!.owner_assurance).toBeUndefined();
    expect(s.recordAcceptanceVerdict(proof, { ticket_id: t.id, refs: [sha('a')], verdict: 'pass', note: 'Independently cleared.' }))
      .toMatchObject({ state: 'accepted', reason: 'independently_accepted' });
  });
});

describe('recorded review activity and shared context', () => {
  const brief = 'd'.repeat(64);
  const sameModel: Actor = { ...proof, model: builder.model! };
  const ref = sha('a');

  it('keeps a shared judgment visible apart from independent verdicts', () => {
    const s = new Store(':memory:');
    const { id } = ticket(s);
    s.recordProductCompletion(builder, {
      ticket_id: id, artifacts: [{ ref, author: builder.name }], note: 'Ready.', brief_sha256: brief,
    });
    const review_activity = { elapsed_ms: 73, actions: [{ kind: 'ran' as const, ref: ref + ':test/review.mjs' }] };
    const result = s.recordAcceptanceVerdict(sameModel, {
      ticket_id: id, refs: [ref], verdict: 'pass', note: 'I ran the acceptance test.', brief_sha256: brief, review_activity,
    });
    const activity = { ...review_activity, source: 'reviewer_reported' };
    expect(result).toMatchObject({
      state: 'pending', reason: 'shared_review_context', verdict: null, verdicts: [],
      judgments: [{ actor: sameModel, verdict: 'pass', brief_sha256: brief, review_activity: activity }],
    });
    expect(s.getEvents(id).at(-1)).toMatchObject({ event_type: 'acceptance_judgment' });
    expect(s.verdictsSince(0).at(-1)).toMatchObject({ judgment_reason: 'shared_review_context', review_activity: activity });
    expect(s.acceptanceCoverage([ref])[0]?.completions[0]).toMatchObject({
      reviewers: [], judgments: [{ name: sameModel.name, reason: 'shared_review_context' }],
    });
    expect(s.unresolvedCompletions({ refs: [ref] })[0]).toMatchObject({ state: 'pending' });

    const fail = s.recordAcceptanceVerdict(proof, {
      ticket_id: id, refs: [ref], verdict: 'fail', note: 'The independent check fails.', brief_sha256: brief,
    });
    expect(fail).toMatchObject({ state: 'failed', verdict: { actor: proof }, judgments: [{ actor: sameModel }] });
    const pending = s.recordProductCompletion(builder, {
      ticket_id: id, artifacts: [{ ref, author: builder.name }], note: 'New review round.', brief_sha256: brief,
    });
    expect(pending).toMatchObject({ state: 'pending', reason: 'stale_verdict' });
    expect(pending).not.toHaveProperty('judgments');
  });

  it('uses the artifact author’s context and does not invent a missing brief or activity', () => {
    const s = new Store(':memory:');
    const { id } = ticket(s);
    s.recordProductCompletion(builder, {
      ticket_id: id, note: 'Ready.',
      artifacts: [{ ref, author: 'colleague', author_context: { model: proof.model!, brief_sha256: brief } }],
    });
    const verdict = { ticket_id: id, refs: [ref], verdict: 'pass' as const, note: 'Fixture passed.' };
    const shared = s.recordAcceptanceVerdict(proof, { ...verdict, brief_sha256: brief });
    expect(shared).toMatchObject({ state: 'pending', reason: 'shared_review_context' });
    expect(shared.judgments![0]).not.toHaveProperty('review_activity');
    const unknown = s.recordAcceptanceVerdict(proof, verdict);
    expect(unknown).toMatchObject({ state: 'pending', reason: 'review_brief_unrecorded' });
    expect(unknown.judgments!.at(-1)).not.toHaveProperty('brief_sha256');
    const different = s.recordAcceptanceVerdict(proof, { ...verdict, brief_sha256: 'e'.repeat(64) });
    expect(different).toMatchObject({ state: 'accepted', verdict: { actor: proof } });
    expect(different.judgments?.map((v) => v.reason)).toEqual(['shared_review_context', 'review_brief_unrecorded']);
  });

  it('refuses raw payloads, sensitive URL components, and malformed time without a write', () => {
    const s = new Store(':memory:');
    const { id } = ticket(s);
    complete(s, id);
    const verdict = { ticket_id: id, refs: [ref], verdict: 'pass' as const, note: 'Fixture passed.' };
    const before = s.maxSeq();
    for (const review_activity of [
      { elapsed_ms: -1 },
      { elapsed_ms: 2, command: 'raw tool input' },
      { actions: [{ kind: 'opened', ref: 'https://example.com/path?key=fixture' }] },
      { actions: [{ kind: 'opened', ref: 'https://user:fixture@example.com/path' }] },
      { actions: [{ kind: 'ran', ref, output: 'raw tool output' }] },
    ]) expect(() => s.recordAcceptanceVerdict(proof, { ...verdict, review_activity: review_activity as never })).toThrow();
    expect(s.maxSeq()).toBe(before);
  });
});

describe('focused fixes', () => {
  const changes = 'Rename the pickup step. Keep the lost-key procedure.';
  const review = (s: Store, id: string, ref: string, verdict: 'pass' | 'fail' = 'pass') =>
    s.recordAcceptanceVerdict(proof, { ticket_id: id, refs: [ref], verdict, note: 'Reviewed the whole offer.' });

  it('keeps the last accepted refs through rejected offers and replay', () => {
    const s = new Store(':memory:');
    const { id } = ticket(s);
    const baseline = complete(s, id).completion!;
    const pass = review(s, id, sha('a')).verdict!;
    const rejected = complete(s, id, sha('b')).completion!;
    review(s, id, sha('b'), 'fail');
    const requested = s.requestFocusedFix(proof, { ticket_id: id, completion_seq: rejected.seq, changes });
    expect(requested.state).toBe('failed');
    const fix = requested.focused_fix!;
    expect(fix).toMatchObject({
      requested_on_completion_seq: rejected.seq, changes, actor: proof,
      baseline: { completion_seq: baseline.seq, verdict_seq: pass.seq, refs: [sha('a')] },
    });
    expect(fix.resolved_by).toBeUndefined();

    expect(complete(s, id, sha('c')).focused_fix).toEqual(fix);
    expect(review(s, id, sha('c'), 'fail').focused_fix).toEqual(fix);
    expect(complete(s, id, sha('d')).focused_fix).toEqual(fix);
    const corrected = review(s, id, sha('d'));
    const resolution = { completion_seq: corrected.completion!.seq, verdict_seq: corrected.verdict!.seq };
    expect(corrected.state).toBe('accepted');
    expect(corrected.focused_fix).toEqual({ ...fix, resolved_by: resolution });
    expect(s.productAcceptance(id, [sha('a')])).toMatchObject({ state: 'pending', focused_fix: corrected.focused_fix });

    complete(s, id, sha('e'));
    expect(review(s, id, sha('e')).focused_fix).toEqual(corrected.focused_fix);
    s.rebuild();
    expect(s.productAcceptance(id).focused_fix).toEqual(corrected.focused_fix);
    s.close();
  });

  it('binds a request to the current offer without changing its acceptance', () => {
    const s = new Store(':memory:');
    const { id } = ticket(s);
    const first = complete(s, id).completion!;
    const request = { ticket_id: id, completion_seq: first.seq, changes };
    expect(() => s.requestFocusedFix(proof, request)).toThrow(/No independently accepted version/);
    review(s, id, sha('a'));
    expect(() => s.requestFocusedFix(builder, request)).toThrow(/own offer/);
    expect(() => s.requestFocusedFix(proof, { ...request, changes: ' ' })).toThrow(/passages or behaviors/);
    const requested = s.requestFocusedFix(proof, request);
    expect(requested.state).toBe('accepted');
    expect(requested.focused_fix?.resolved_by).toBeUndefined();
    const next = complete(s, id).completion!; // Same refs, different offer.
    expect(() => s.requestFocusedFix(proof, request)).toThrow(/current completion sequence/);
    const revised = s.requestFocusedFix(proof, { ...request, completion_seq: next.seq, changes: 'Only rename pickup.' });
    expect(revised.focused_fix?.baseline).toEqual(requested.focused_fix?.baseline);
    expect(revised.focused_fix?.changes).toBe('Only rename pickup.');
    s.close();
  });
});
