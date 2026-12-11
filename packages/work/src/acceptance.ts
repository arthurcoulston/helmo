import { AcceptanceVerdict, FocusedFix, HelmoEvent, OwnerAssurance, ProductAcceptance, ProductCompletion, ReviewActivity, ReviewJudgment, ReviewJudgmentReason } from './types.js';

/** Pure event-log projection shared by Store and replay checks.
 *
 *  A completion has one current verdict per reviewer. The strictest verdict
 *  governs, and only a new completion clears a failure. With no independent
 *  verdict, an owner's recorded assurance is reported separately.
 */

const sortedRefs = (refs: string[] | undefined): string => JSON.stringify((refs ?? []).slice().sort());

/** The two gates a verdict must pass to count at all: it reviewed exactly the
 *  refs this completion declared, and its actor neither recorded the
 *  completion nor is named as an author of what it reviews. `recordAcceptanceVerdict`
 *  refuses both at the door; they are re-checked here because the projection
 *  also reads logs written before those refusals, and rebuilt ones. */
function qualifies(completion: ProductCompletion, verdict: AcceptanceVerdict): boolean {
  if (sortedRefs(verdict.refs) !== sortedRefs(completion.artifacts.map((a) => a.ref))) return false;
  if (completion.actor.name === verdict.actor.name) return false;
  if (completion.artifacts.some((a) => a.author === verdict.actor.name)) return false;
  return true;
}

/** §2.2: a reviewer's latest verdict is their verdict. A Map keyed on actor
 *  name and filled in seq order leaves exactly that, so aggregation runs across
 *  reviewers rather than across writes. This is the only place last-write-wins
 *  survives, and it is scoped to one actor's own opinion.
 *
 *  Exported because `acceptanceCoverage` reports who has cleared a commit, and
 *  a second derivation of "whose verdict stands" could disagree with the state
 *  beside it — the reason `projectAcceptance` itself lives outside Store. */
export function standingVerdicts<T extends AcceptanceVerdict>(qualifying: T[]): T[] {
  const perReviewer = new Map<string, T>();
  for (const v of qualifying) perReviewer.set(v.actor.name, v);
  return [...perReviewer.values()];
}

function toCompletion(event: HelmoEvent): ProductCompletion {
  const assurance = event.payload['owner_assurance'] as OwnerAssurance | undefined;
  return {
    seq: event.seq,
    ts: event.ts,
    actor: event.actor,
    artifacts: event.payload['artifacts'] as ProductCompletion['artifacts'],
    note: event.payload['note'] as string,
    ...(event.payload['brief_sha256'] ? { brief_sha256: event.payload['brief_sha256'] as string } : {}),
    ...(assurance ? { owner_assurance: assurance } : {}),
  };
}

function toVerdict(event: HelmoEvent): AcceptanceVerdict {
  return {
    seq: event.seq,
    ts: event.ts,
    actor: event.actor,
    refs: event.payload['refs'] as string[],
    verdict: event.payload['verdict'] as 'pass' | 'fail',
    note: event.payload['note'] as string,
    ...(event.payload['brief_sha256'] ? { brief_sha256: event.payload['brief_sha256'] as string } : {}),
    ...(event.payload['review_activity'] ? { review_activity: event.payload['review_activity'] as ReviewActivity } : {}),
  };
}

/** Project one ticket's acceptance state.
 *
 *  `events` is that ticket's completion, verdict, and non-independent judgment
 *  events in `seq` order; anything else is ignored. `expectedRefs` is the
 *  caller asking "accepted against THESE refs?" — a mismatch is stale, never
 *  accepted, and it is checked only on the accept path because a FAIL on the
 *  recorded refs is a fact about the completion, not about the asker.
 */
export function projectAcceptance(events: HelmoEvent[], expectedRefs?: string[]): ProductAcceptance {
  const current = projectRound(events, expectedRefs);
  const request = events.filter((e) => e.event_type === 'focused_fix_requested').at(-1);
  if (!request) return current;

  const requestedOn = request.payload['requested_on_completion_seq'] as number;
  const resolved = acceptedRound(events, request.seq);
  const focused_fix: FocusedFix = {
    seq: request.seq,
    ts: request.ts,
    actor: request.actor,
    requested_on_completion_seq: requestedOn,
    changes: request.payload['changes'] as string,
    baseline: request.payload['baseline'] as FocusedFix['baseline'],
    ...(resolved ? { resolved_by: { completion_seq: resolved.completion_seq, verdict_seq: resolved.verdict_seq } } : {}),
  };
  return { ...current, focused_fix };
}

/** Apply the live verdict rules to each historical offer. For a new request
 * pick the latest accepted baseline. For a pending request pick the first
 * later accepted offer, so unrelated future offers do not move its answer. */
export function acceptedRound(events: HelmoEvent[], after?: number): FocusedFix['baseline'] | undefined {
  let end = events.length;
  let accepted: FocusedFix['baseline'] | undefined;
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i]!;
    if (after !== undefined && event.seq <= after) break;
    if (event.event_type !== 'product_completed') continue;
    const round = projectRound(events.slice(i, end));
    if (round.state === 'accepted') {
      accepted = {
        completion_seq: event.seq,
        verdict_seq: round.verdict!.seq,
        refs: round.completion!.artifacts.map((a) => a.ref),
      };
      if (after === undefined) break;
    }
    end = i;
  }
  return accepted;
}

function projectRound(events: HelmoEvent[], expectedRefs?: string[]): ProductAcceptance {
  const completionEvent = events.filter((e) => e.event_type === 'product_completed').at(-1);
  if (!completionEvent) {
    return { state: 'not_requested', reason: 'no_completion', completion: null, verdict: null, verdicts: [] };
  }
  const completion = toCompletion(completionEvent);

  // A later completion supersedes every earlier verdict and returns acceptance
  // to pending — the remediation handback (§2.1), unchanged.
  const inRound = events
    .filter((e) => e.event_type === 'acceptance_verdict' && e.seq > completion.seq)
    .map(toVerdict);
  const qualifying = inRound.filter((v) => qualifies(completion, v));
  // A judgment uses a separate event so a pre-upgrade reader cannot mistake
  // its PASS for acceptance. Keep the original judgment and its recorded basis.
  const judgments: ReviewJudgment[] = events
    .filter((e) => e.event_type === 'acceptance_judgment' && e.seq > completion.seq)
    .map((e) => ({ ...toVerdict(e), reason: e.payload['judgment_reason'] as ReviewJudgmentReason }));
  const withJudgments = judgments.length ? { judgments } : {};

  if (!qualifying.length) {
    // Nothing counts, so the state is a refusal. Report it against the newest
    // verdict written, which is the one whose refs or author the reader has to
    // look at to understand why it does not count.
    const last = inRound.at(-1);
    const lastJudgment = judgments.at(-1);
    if (lastJudgment && (!last || lastJudgment.seq > last.seq)) {
      return { state: 'pending', reason: lastJudgment.reason, completion, verdict: null, verdicts: [], judgments };
    }
    if (!last) {
      // Nobody has judged this offer. An owner assurance answers exactly that
      // gap and only that gap: it stands where no verdict was
      // recorded against this completion at all, and a verdict — any verdict,
      // qualifying or not — takes the decision back off the owner. So an
      // assurance can never argue with a review, and the states below keep
      // saying precisely why a review did not count.
      if (completion.owner_assurance) {
        // The caller's manifest question is asked of an assurance exactly as
        // it is asked of a pass: an assurance of other refs assures nothing
        // about these.
        if (expectedRefs && sortedRefs(expectedRefs) !== sortedRefs(completion.artifacts.map((a) => a.ref))) {
          return { state: 'pending', reason: 'stale_verdict', completion, verdict: null, verdicts: [] };
        }
        return { state: 'owner_assured', reason: 'owner_assured', completion, verdict: null, verdicts: [] };
      }
      const anyEarlierVerdict = events.some((e) => e.event_type === 'acceptance_verdict' || e.event_type === 'acceptance_judgment');
      return {
        state: 'pending',
        reason: anyEarlierVerdict ? 'stale_verdict' : 'missing_verdict',
        completion,
        verdict: null,
        verdicts: [],
      };
    }
    const refsMatch = sortedRefs(last.refs) === sortedRefs(completion.artifacts.map((a) => a.ref));
    return {
      state: 'pending',
      reason: refsMatch ? 'self_authored_verdict' : 'stale_verdict',
      completion,
      verdict: last,
      verdicts: [],
      ...withJudgments,
    };
  }

  const standing = standingVerdicts(qualifying);
  const fails = standing.filter((v) => v.verdict === 'fail');

  // §2.3: strictest governs, and a FAIL is sticky. The governing verdict is the
  // earliest standing FAIL — the one the release path was entitled to see — so
  // `verdict` keeps meaning "the verdict that governs" for every reader that
  // never learns about the set.
  if (fails.length) {
    const governing = fails.reduce((a, b) => (a.seq <= b.seq ? a : b));
    return {
      state: 'failed',
      reason: fails.length === standing.length ? 'review_failed' : 'contested',
      completion,
      verdict: governing,
      verdicts: qualifying,
      ...withJudgments,
    };
  }

  // Every reviewer passed. §2.5 keeps one PASS sufficient: what a sufficient
  // review looks like is an open question, and answering it here would be
  // policy smuggled in as a bug fix.
  const governing = standing.reduce((a, b) => (a.seq >= b.seq ? a : b));
  if (expectedRefs && sortedRefs(expectedRefs) !== sortedRefs(completion.artifacts.map((a) => a.ref))) {
    return { state: 'pending', reason: 'stale_verdict', completion, verdict: governing, verdicts: qualifying, ...withJudgments };
  }
  return { state: 'accepted', reason: 'independently_accepted', completion, verdict: governing, verdicts: qualifying, ...withJudgments };
}
