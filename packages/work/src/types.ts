export const STATUSES = ['open', 'in_progress', 'awaiting_human', 'done', 'cancelled'] as const;
export type Status = (typeof STATUSES)[number];

export const DEP_TYPES = ['blocks', 'depends_on', 'parent', 'discovered_from', 'relates'] as const;
export type DepType = (typeof DEP_TYPES)[number];

export const BLAST_RADII = ['none', 'draft', 'records', 'sent', 'published'] as const;
export type BlastRadius = (typeof BLAST_RADII)[number];

export const CONFIDENCES = ['routine', 'spot_check', 'needs_review'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

/** What an evidence item is FOR, recorded rather than guessed from how its ref
 *  is spelled. Independent of `kind`: any kind can be the result, and no role
 *  implies a kind. Optional because nothing is back-filled — every item
 *  written before this field exists stays unstated. */
export const EVIDENCE_ROLES = ['result', 'supporting', 'review'] as const;
export type EvidenceRole = (typeof EVIDENCE_ROLES)[number];

/** The work category an author chooses for a completed ticket.
 *  Ticket `type` is an open
 *  routing noun and stays one: `build` is never read as Feature, Improvement
 *  or Bug fix, because which of the three a build was is a judgment only its
 *  author holds. */
export const COMPLETION_CATEGORIES = [
  'feature', 'improvement', 'bug_fix', 'maintenance', 'research',
  'planning_design', 'documentation_content', 'operations', 'review', 'incident',
] as const;
export type CompletionCategory = (typeof COMPLETION_CATEGORIES)[number];

/** One paragraph. The ceiling is in Unicode code points rather than UTF-16
 *  units, so an account written with emoji or outside the BMP is measured the
 *  same length its author sees. */
export const COMPLETION_SUMMARY_MAX = 280;

/** What the author says the work produced, materialized on the ticket.
 *  `author` and `recorded_at` are Helmo's to fill: an account is only worth
 *  reading if the name on it is the name that wrote it. */
export interface CompletionAccount {
  category: CompletionCategory;
  summary: string;
  author: string;
  recorded_at: string;
}

/** What a caller supplies. The other two fields are refused rather than
 *  ignored — a caller that thinks it set the author would otherwise never
 *  learn that Helmo overwrote it. */
export type CompletionAccountInput = Pick<CompletionAccount, 'category' | 'summary'>;

/** The authoritative current record of a piece of work.
 *
 *  A ticket body can grow beyond one response. An arbitrary excerpt can
 *  omit current obligations or make an outdated instruction look current.
 *
 *  So the division is AUTHORED, not derived. A brief is what is true NOW,
 *  written by whoever knows: the objective, the obligations and decisions
 *  still live, what must hold for the work to be done, where it stands, and
 *  what blocks it. The body keeps the complete narrative, including every
 *  obligation since discharged, and is served as a page.
 *
 *  Its whole point is that it always fits, so a reader that gets a brief got
 *  all of it. That is why every field is capped at WRITE time (see
 *  BRIEF_BYTES) rather than bounded on the way out. A brief is never
 *  summarised, inferred or back-filled from a body: a ticket without one
 *  reads `brief: null`, and the reading says plainly that the authority here
 *  was never recorded. */
export interface BriefInput {
  /** What this work is for. */
  objective: string;
  /** Standing obligations and recorded decisions still in force. */
  obligations?: string[];
  /** What must hold for this to be done. */
  acceptance?: string[];
  /** Where it stands now. */
  state: string;
  /** What stands in the way, with whose it is to move. */
  blockers?: string[];
}

/** A brief as stored and served. Both stamps are Helmo's to fill: a current
 *  record is only worth trusting if the name and the moment on it are the
 *  ones that wrote it, and `recorded_at` against the ticket's `updated_at` is
 *  how a reader sees that work has happened since this was last reconciled
 *  (`StateReading.brief_reconciled` states it, so nobody has to do the
 *  arithmetic). */
export interface Brief extends Required<BriefInput> {
  author: string;
  recorded_at: string;
}

/** Characters in `objective` or `state`. A paragraph each: the brief is the
 *  current record, and the body is where the account belongs. */
export const BRIEF_FIELD_MAX = 1_200;

/** Characters in one obligation, acceptance condition or blocker. */
export const BRIEF_ITEM_MAX = 400;

/** Items in any one of the three lists. Above this the work has stopped being
 *  one ticket. */
export const BRIEF_ITEMS_MAX = 20;

/** Bytes the serialized brief may carry — the binding ceiling, since the
 *  per-field maxima multiply out well past it. A third of STATE_BYTES, so the
 *  authority always fits inside a state response alongside the ticket's own
 *  fields, whatever else the response carries. Enforced on write: a brief
 *  that does not fit is refused with the overage, never truncated. */
export const BRIEF_BYTES = 8_000;

export const ACTOR_KINDS = ['agent', 'orchestrator', 'human'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export interface Actor {
  name: string;
  kind: ActorKind;
  model?: string;
  version?: string;
  /** Launcher/server-bound claim owner; callers may only echo this stamp. */
  session?: string;
  /** The one supervised launch this write belongs to. Only a trusted
   *  server environment sets it; see writingActor. */
  generation?: string;
}

/** Who to record as the writer, given what the caller passed and what the
 *  server environment holds. Outside a pooled launch, name/kind and truthful
 *  model/version remain the caller's to state. Session ownership
 *  comes only from the launcher/server's HELMO_ACTOR, including its absence
 *  for an unstamped attended or remote server. Omission inherits the stamp
 * ; an explicit conflict refuses, so a caller cannot borrow another
 *  claim's stamp or shed its own. MCP and CLI share this resolution. */
export function writingActor(override: Actor | undefined, env: Actor | null): Actor {
  if (env?.generation) return boundActor(override, env);
  if (override?.generation) throw new HelmoError('generation is bound by a supervised server environment; a caller cannot state one.');
  if (!override) return env ?? ({} as Actor);
  if (override.session !== undefined && override.session !== env?.session) {
    throw new HelmoError(`session_identity_conflict: this server is bound to session ${JSON.stringify(env?.session ?? null)}; the caller stated ${JSON.stringify(override.session)}. Omit session to use the server-bound identity.`);
  }
  // An unattended seat's marks belong to its bound seat, not a name
  // supplied in a tool call. Keep attended relay identities unchanged.
  if (env?.session?.trim().startsWith('rev:')) {
    if (override.name !== undefined && override.name !== env.name) {
      throw new HelmoError('supervised_identity_conflict: omit name to use the bound seat.');
    }
    return { ...override, name: env.name, session: env.session };
  }
  return { ...override, session: env?.session };
}

/** A supervised parallel worker's environment binds role, worker and launch
 *  generation. Sibling workers share the role name, so a caller able
 *  to restate its session or generation could write as its sibling.
 *  Conflicting fields refuse rather than being silently corrected, so a
 *  spoof is visible; omitted ones inherit, so ownership cannot be shed by
 *  leaving them out. Model and version stay the caller's to state. */
function boundActor(override: Actor | undefined, env: Actor): Actor {
  if (!override) return env;
  for (const field of ['name', 'kind', 'session', 'generation'] as const) {
    if (override[field] !== undefined && override[field] !== env[field]) {
      throw new HelmoError(`supervised_identity_conflict: this server is bound to ${field} "${env[field]}"; the caller stated "${override[field]}". Omit ${field} to write as the bound worker.`);
    }
  }
  return { ...env, ...(override.model ? { model: override.model } : {}), ...(override.version ? { version: override.version } : {}) };
}

export interface Evidence {
  /** How the ref is spelled, and therefore how it is rendered and checked for
   *  reachability. Declared as five values and enforced at the tool boundary,
   *  but the JSON column can contain values outside that schema. Treat
   *  it as an open string rather than an exhaustive union. */
  kind: 'commit' | 'file' | 'url' | 'draft' | 'other';
  ref: string;
  note?: string;
  /** What the item is for. Absent means the purpose was never recorded. */
  role?: EvidenceRole;
}

export interface ReviewBasis {
  model: string;
  brief_sha256: string;
}

export type ReviewJudgmentReason = 'shared_review_context' | 'review_brief_unrecorded';

export interface ReviewActivityInput {
  elapsed_ms?: number;
  actions?: { kind: 'opened' | 'ran'; ref: string }[];
}

export interface ReviewActivity extends ReviewActivityInput {
  source: 'reviewer_reported';
}

export interface ProductArtifact {
  /** Immutable source snapshot. Full commit hashes are required so an
   *  acceptance remains tied to one unambiguous tree. */
  ref: string;
  author: string;
  /** Use when the artifact author’s provenance is known separately from the offer writer. */
  author_context?: ReviewBasis;
}

export interface ProductCompletion {
  seq: number;
  ts: string;
  actor: Actor;
  artifacts: ProductArtifact[];
  note: string;
  brief_sha256?: string;
  /** Present only where the owner published under their own assurance
   *  because no independent reviewer was operating. See `OwnerAssurance`. */
  owner_assurance?: OwnerAssurance;
}

/** The owner's own statement that a completion is fit to ship, recorded where
 *  the independent review it would otherwise wait on has been retired.
 *
 *  It is deliberately NOT a verdict. It carries no reviewer, it reads as its
 *  own acceptance state rather than as `accepted`, and it names the authority
 *  that retired the review — so every reader that meant "someone other than
 *  the author judged this" keeps refusing, and only a reader taught about this
 *  state lets it through. The alternative was the author recording a
 *  PASS on their own work, which is the one thing `recordAcceptanceVerdict`
 *  exists to refuse.
 *
 *  The store cannot verify that `checks` were run; nothing in a record can.
 *  What it does is make the claim explicit, attributed and immutable, so the
 *  mechanical half stays where it can actually be enforced — in the
 *  publication gate that re-runs the scanners against the same refs. */
export interface OwnerAssurance {
  /** The substantive checks the owner actually ran on exactly these refs, one
   *  statement each, with the evidence a reader would go and look at. */
  checks: string[];
  /** Who retired the independent review for this record, where that is on the
   *  record, and in their own words. The same shape, and the same reason, as
   *  Roadmap's `operator_direction`: a decision that happened is recorded with
   *  its provenance instead of being represented as independent. */
  direction: { decided_by: string; source: string; quote: string };
}

export interface AcceptanceVerdict {
  seq: number;
  ts: string;
  actor: Actor;
  refs: string[];
  verdict: 'pass' | 'fail';
  note: string;
  brief_sha256?: string;
  review_activity?: ReviewActivity;
}

export interface ReviewJudgment extends AcceptanceVerdict {
  reason: ReviewJudgmentReason;
}

export interface FocusedFix {
  seq: number;
  ts: string;
  actor: Actor;
  requested_on_completion_seq: number;
  changes: string;
  baseline: { completion_seq: number; verdict_seq: number; refs: string[] };
  /** The replacement that passed, not a verdict on the original baseline. */
  resolved_by?: { completion_seq: number; verdict_seq: number };
}

export interface ProductAcceptance {
  /** Most recent focused fix, kept with both the offer and its readback. */
  focused_fix?: FocusedFix;
  /** `owner_assured` is a fourth terminal answer, not a flavour of
   *  `accepted`: the work was offered, nobody independent judged it, and the
   *  owner stated it is fit to ship under a recorded authority. It is its own
   *  value so that every existing `state === 'accepted'` reader refuses it —
   *  the only direction a gate may be wrong in. */
  state: 'not_requested' | 'pending' | 'failed' | 'accepted' | 'owner_assured';
  /** `contested` is deliberately distinct from `review_failed`: the release
   *  path treats them identically — neither ships — but a human reading the
   *  dashboard needs to know whether the reviewers agree it failed or whether
   *  they disagree. Agreement between agents is cheap; disagreement is the
   *  expensive signal, and collapsing the two would lose it. */
  reason: 'no_completion' | 'missing_verdict' | 'stale_verdict' | 'self_authored_verdict' | 'review_failed' | 'contested' | 'independently_accepted' | 'owner_assured' | ReviewJudgmentReason;
  completion: ProductCompletion | null;
  /** The verdict that GOVERNS: the earliest standing FAIL if one exists, and
   *  otherwise the newest PASS. Readers that predate the verdict set keep
   *  working unchanged. */
  verdict: AcceptanceVerdict | null;
  /** Every qualifying verdict on the current completion, in `seq` order,
   *  including a reviewer's superseded earlier opinions. Disagreement is
   *  reported here, never resolved away. */
  verdicts: AcceptanceVerdict[];
  /** Current-round judgments that cannot serve as independent acceptance. */
  judgments?: ReviewJudgment[];
}

/** One ticket still holding a verdict on commits a caller named — the row
 *  `unresolvedCompletions` returns. It carries no ticket status on purpose:
 *  acceptance and status are independent, and a `done` ticket holds a PENDING
 *  verdict exactly as a live one does. */
export interface UnresolvedCompletion {
  ticket_id: string;
  /** Narrower than `ProductAcceptance['state']` by construction: `accepted`,
   *  `owner_assured` and `not_requested` are not holds and are never
   *  returned. An owner assurance is an answer, so nothing is waiting on a
   *  verdict; whether that answer is enough stays the caller's policy, read
   *  off `acceptanceCoverage`. */
  state: 'pending' | 'failed';
  reason: ProductAcceptance['reason'];
  /** Which of the asked-about refs this ticket's CURRENT completion names, in
   *  the completion's own order. Refs only an earlier, superseded completion
   *  named are not holds and do not appear. */
  refs: string[];
  /** `seq` of that completion — when the hold was taken. */
  completion_seq: number;
}

/** One ticket whose CURRENT completion names a commit a caller asked about —
 *  the row `acceptanceCoverage` reports under each ref. Where
 *  `UnresolvedCompletion` says what is still holding a commit, this says who
 *  has judged it, including when the answer is "one reviewer, and nobody
 *  asked a second". */
export interface CoveringCompletion {
  ticket_id: string;
  /** Every state a completion can be in, `accepted` and `owner_assured`
   *  included — the ones `UnresolvedCompletion` cannot carry, and the ones a
   *  publication gate has to see to know whether a review happened at all,
   *  and whether anyone other than the author did it. */
  state: Exclude<ProductAcceptance['state'], 'not_requested'>;
  reason: ProductAcceptance['reason'];
  /** `seq` of that completion — when the work was offered. */
  completion_seq: number;
  /** Each reviewer's OWN standing verdict on that completion,
   *  in the order they first qualified.
   *  Superseded earlier opinions by the same reviewer are not here; a
   *  disagreement between two reviewers is, as two rows. Every reviewer
   *  listed is independent of the completion's writer and of its artifacts'
   *  authors, because a verdict that is not never qualifies. */
  reviewers: { name: string; verdict: 'pass' | 'fail'; seq: number }[];
  judgments?: { name: string; verdict: 'pass' | 'fail'; seq: number; reason: ReviewJudgmentReason }[];
}

/** What the record knows about one commit a caller named. An empty
 *  `completions` means nobody has offered this commit for review — the
 *  situation an `acceptance-holds` read cannot distinguish from a cleared one,
 *  and the whole point of this read. */
export interface AcceptanceCoverage {
  ref: string;
  completions: CoveringCompletion[];
  /** Tickets that named this ref only in a completion since superseded by a
   *  later offer. Their verdicts answer an offer nobody is standing behind, so
   *  they are not coverage — but a reader deciding whether a commit was ever
   *  looked at needs to see that it once was. */
  superseded: string[];
}

export interface ReleaseHandoffReceipt {
  path: string;
  sha256: string;
}

/** The latest immutable release handoff projected onto its release ticket.
 * Later completion or verdict events make the projection stale without
 * rewriting the event that recorded what was offered. */
export interface ReleaseHandoff {
  seq: number;
  ts: string;
  actor: Actor;
  manifest_sha256: string;
  manifest: Record<string, unknown>;
  technical_ticket: string;
  technical_completion_seq: number;
  technical_verdict_seq: number;
  technical_reviewer: string;
  clearance_ticket: string;
  clearance_completion_seq: number;
  clearance_verdict_seq: number;
  clearance_reviewer: string;
  gate_receipt: ReleaseHandoffReceipt;
  publisher_receipt: ReleaseHandoffReceipt;
  decision: string;
  why_human: string;
  sitting_with: string;
  current: boolean;
  stale_reason: string | null;
}

export interface TicketProgress {
  at: string;
  note: string;
  actor: Pick<Actor, 'name' | 'kind'>;
}

/** What one return asks the human, in the order it is read. The issue
 *  first — `situation` then `question` — and then EITHER the recommendation on
 *  its own OR two or three genuinely equal choices. Options are optional
 *  because requiring them made every asker invent alternatives to satisfy the
 *  schema, and a manufactured choice costs the reader the same attention as a
 *  real one. Stored normalised: an asker who sends none gets `[]`, never
 *  undefined, so no reader has two shapes to handle. */
interface RequestRouting {
  /** The assigned owner at request time, when the requester opted in. */
  resume_assignee?: string;
}

export interface Question extends RequestRouting {
  situation: string;
  question: string;
  options: { label: string; consequence: string }[];
  recommendation: string;
  why_not_act?: string; // Absent on decisions recorded before v6.
  if_unanswered?: string;
}

/** What an asker may send: `options` omitted entirely when the recommendation
 *  stands on its own. The stored Question always carries the array. */
export type QuestionInput = Omit<Question, 'options' | 'why_not_act' | keyof RequestRouting> & { why_not_act: string; options?: Question['options']; operation_manifest_id?: string; resume_to_owner?: boolean };

export const WHY_NOT_ACT_GUIDANCE = 'Explain in one sentence why you did not act on your recommendation.';

/** An action asks the operator to perform a step. A decision asks for
 *  approval or a choice. They use separate paths.
 *
 *  `why_human` is the field that keeps them apart. If the honest answer is
 *  "an agent could do this, I just want it approved first", there is no action
 *  to request and the asker owes a decision instead. Requiring the reason is
 *  the only place that distinction cannot be skipped. */
export interface ActionRequest extends RequestRouting {
  situation: string;
  /** What the human does, concretely enough to act on without opening the
   *  ticket, and roughly what it costs them. */
  action: string;
  /** Why this needs the human's own hands rather than an agent's. */
  why_human: string;
  if_unanswered?: string;
}

export type ActionRequestInput = Omit<ActionRequest, keyof RequestRouting> & { resume_to_owner?: boolean };

/** The stored pending request, discriminated. A request written before the
 *  kind existed carries no `kind` and reads as a decision, which is what it
 *  was: no new meaning is inferred from an old
 *  record, and every kind is explicit from its first write. */
export type HumanRequest =
  | ({ kind: 'decision' } & Question)
  | ({ kind: 'action' } & ActionRequest);

export const REQUEST_KINDS = ['decision', 'action'] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

/** The human reporting that they did it. Deliberately NOT an `Answer`: there
 *  is no `resolution` and no `chosen_option`, so this cannot close a ticket
 *  and cannot record a choice. A completed action is not permission, and it is
 *  not the agent's later verification that the action worked; those are three
 *  separate records and the shape is what holds them apart. */
export interface ActionReport {
  /** What they actually did, in their own words. */
  did: string;
}

/** One recorded action report, as the sweep and any auditor read it back. */
export interface ActedEvent {
  seq: number;
  ts: string;
  ticket_id: string;
  actor: Pick<Actor, 'name' | 'kind'> & { session?: string };
  did: string;
}

export interface Answer {
  answer: string;
  chosen_option?: string;
  resolution: 'resume' | 'done' | 'cancelled';
}

/** A recorded answer as a reader gets it back, carrying the one thing the
 *  stored payload cannot say: an agent wrote this, relaying rather than
 *  deciding. Absent means the human or an orchestrator recorded it. A
 *  downstream seat reads the answer, not the event log, so the distinction
 *  has to travel with it. */
export interface LastAnswer extends Answer {
  relayed_by_agent?: true;
}

/** One recorded answer, as the sweep and any auditor read it back: who
 *  wrote it, on what, and what they said. The actor's session is carried
 *  because it is the channel — 'dashboard' answers arrive without a meeting. */
export interface AnswerEvent {
  seq: number;
  ts: string;
  ticket_id: string;
  actor: Pick<Actor, 'name' | 'kind'> & { session?: string };
  resolution: Answer['resolution'];
  chosen_option?: string;
  answer: string;
}

/** One recorded acceptance verdict, as the sweep and any auditor read it
 *  back. Helmo's actor is caller-supplied and the store file is
 *  user-writable, so a verdict in a reviewer's name is only as trustworthy as
 *  the daily replay that shows it to them. The ticket's current
 *  workstream rides along because that is how the sweep scopes its read. */
export interface VerdictEvent {
  seq: number;
  ts: string;
  ticket_id: string;
  workstream: string;
  actor: Pick<Actor, 'name' | 'kind'> & { session?: string };
  refs: string[];
  verdict: 'pass' | 'fail';
  note: string;
  brief_sha256?: string;
  review_activity?: ReviewActivity;
  judgment_reason?: ReviewJudgmentReason;
}

export interface Ticket {
  id: string;
  title: string;
  body: string;
  workstream: string;
  project: string | null; // optional grouping tag, e.g. a roadmap project id — the join key for rollups
  type: string;
  labels: string[];
  status: Status;
  priority: number;
  assignee: string | null;
  evidence: Evidence[];
  confidence: Confidence | null;
  uncertainty_note: string | null;
  blast_radius: BlastRadius;
  /** The pending DECISION, unchanged in type and meaning. An action-pending
   *  ticket leaves this null, so a reader that knows only about questions
   *  cannot mistake an action for one. */
  question: Question | null;
  action: ActionRequest | null; // the pending ACTION for the human
  tokens_total: number;
  cost_usd_total: number;
  schedule: string | null; // set = recurring template (spawns instances, never ready itself)
  not_before: string | null; // ISO instant before which the ticket is withheld from ready queues
  needs_human: boolean; // open work requiring a sitting with the operator; withheld from agent queues
  sitting: string | null; // what that sitting needs from the operator, in one line
  sitting_with: string | null; // the agent to sit with; a prose line cannot be asked which one
  release_handoff: ReleaseHandoff | null; // explicit release invitation; stale records return to agents
  lane: string | null; // the stream of work, and workspace, a pool worker serves; null is the general pool
  obstacle: Obstacle | null; // an actual impediment, independent of intentional pauses
  capacity_hold: CapacityHold | null; // deliberate spending hold; visible, never ready or directly claimable
  /** What the author says this work produced, or null when nobody has said
   *  (every ticket closed before the field existed, and every human answer
   *  that resolved one as done). Null is displayed as missing; no summary is
   *  ever derived from a title, a note or a done status. */
  completion_account: CompletionAccount | null;
  /** The authoritative current record, or null where nobody has written one —
   *  which is every ticket filed before the field existed. Null is served as
   *  unrecorded; nothing is derived from the body. */
  brief: Brief | null;
  workflow_attempt_id: string | null; // immutable workflow obligation; null preserves ordinary ticket semantics
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface Obstacle {
  reason: string;
  resume_when: string;
  owner?: string; // absent means the ticket assignee; unassigned remains unknown
}

/** A recurring template's derived readout; see Store.recurrence. */
export interface RecurrenceReadout {
  state: 'active' | 'paused' | 'degraded' | 'retired';
  schedule: string;
  paused_until?: string | null;
  obstacle?: Obstacle;
  next_due: string | null;
  pending_slot: { due: string; held_by: string } | null; // 'paused', 'next_read', or the in-motion instance id
  counts: { instances: number; served: number; missed: number; cancelled: number; live: number };
  cost_usd_total: number;
  recent: { id: string; due: string | null; status: Status; missed: boolean; completion: string | null; cost_usd: number }[];
}

export interface CapacityHold {
  kind?: 'capacity' | 'pause'; // absent is legacy/unclassified; never inferred from reason
  reason: string;
  provenance: string;
  reconsider_when: string;
  release?: CapacityRelease;
}

export interface CapacityRelease {
  batch_id: string;
  until: string;
  stop_conditions: string;
  shared_reserve: string;
}

export interface Dep {
  from_id: string;
  to_id: string;
  type: DepType;
}

export type EventType = 'meeting_started' | 'meeting_closed' | 'meeting_expired' | 'created' | 'updated' | 'returned' | 'return_withdrawn' | 'answered' | 'linked' | 'unlinked' | 'spend' | 'workstream_set' | 'workstream_renamed' | 'hygiene_disposed' | 'notice_set' | 'product_completed' | 'acceptance_verdict' | 'acceptance_judgment' | 'focused_fix_requested' | 'release_handoff_recorded' | 'test_result_recorded' | 'acted' | 'leader_set' | 'self_triage_set' | 'direction_correction_response';

/** The standing notice: a one-line current priority with its provenance,
 *  riding along on every ticket-queue response the way workstream steering
 *  does. Helmo knows nothing about what writes it (a roadmap tool, a meeting,
 *  a script); it is disclosure to the fleet, not tasking. */
export interface Notice {
  text: string;
  provenance: string;
  updated_at: string;
}

/** Operator steering for a stream of work: numbers and names only.
 *  `budget_usd` is a disclosed plan, not a kill switch. There is no `goal`:
 *  standing prose in a store field is agent context outside caps and review. The column persists for replay only. */
export interface Workstream {
  name: string;
  budget_usd: number | null;
  seat: string | null; // the agent unassigned filings here are reserved to at creation
  updated_at: string;
}

export interface WorkstreamInfo extends Workstream {
  spent_usd: number;
  remaining_usd: number | null; // null when no finite cap is set (budget null or zero)
}

/** Which of the three ways work reaches the operator issued a request
 *. The two stored `RequestKind`s plus the sitting, which is
 *  deliberately not one of them: a sitting is the `needs_human` marker, it
 *  carries no fingerprint and no control, and the response to it happens in
 *  the sitting. For counting what arrived on the operator's dashboard the
 *  three are one list; for answering it they are not. */
export type ActivityRequestKind = RequestKind | 'sitting';

/** The timestamped record the activity reading counts, as the store reads it.
 *  Raw items rather than totals: bucketing is a projection's business, and the
 *  window the caller asked for is not necessarily the window it will draw.
 *  `recording_began_at` is the first event this store holds at all — the line
 *  between "nothing happened" and "nothing was being recorded yet", which a
 *  chart must never draw as a zero. */
export interface ActivityEvents {
  tokens: { at: string; tokens: number }[];
  completions: { at: string; id: string }[];
  requests: { at: string; id: string; kind: ActivityRequestKind }[];
  recording_began_at: string | null;
}

/** A runway exclusion reason whose onset the event log can date.
 *  The other three cannot be dated: `finite_limit` would need cumulative
 *  spend replayed against the budget's own change history, and the two seat
 *  reasons are live state that is never written down at all.
 *
 *  Why this exists: an exclusion says why work cannot run *now*. Classifying a
 *  past interval from it would explain the week out of this minute's snapshot —
 *  a hold recorded one minute ago is a true answer to the present question and
 *  no evidence about the interval. The onset is what separates the two. */
export type DatableCause = 'hold' | 'date_gate' | 'missing_human_input';

/** When a ticket's CURRENT cause began, and which entry says so.
 *
 *  `at` is the start of the cause's unbroken run, not merely the last write
 *  touching it: a hold amended mid-run has been in force since the original,
 *  and reading the amendment would understate how far back the cause reaches. */
export interface CauseOnset {
  id: string;
  cause: DatableCause;
  at: string;
  source: EventType;
}

export interface HelmoEvent {
  seq: number;
  ts: string;
  ticket_id: string;
  event_type: EventType;
  actor: Actor;
  payload: Record<string, unknown>;
}

export class HelmoError extends Error {}
