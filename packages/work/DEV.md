# DEV — coding context for helmo

## Related records in a worker launch

A launch keeps its one execution assignment. It may update a directly linked
ticket's record when that ticket is not in progress, including clearing an
obsolete capacity hold or appending evidence. Status, handoff and takeover
changes still require the ticket's own assignment.
Sibling execution claims and attended session ownership remain fenced even
when linked; retired generations cannot write. Notes remain available for
coordination on other active work. A link records relevance, not a new grant
of authority: the worker's remit and the operator's grants still govern.

## Dependency and readiness agent contract

`depends_on` is normalized to the legacy FROM-waits-on-TO `blocks` edge before
writing an event. Reads retain `deps` verbatim and add direct `depends_on` IDs.
Removal through either spelling removes the same row, including old data.

`obstacle` is nullable JSON materialized through ordinary `updated` events and
rebuild. Its reason and resume_when are required; owner is optional and resolves
from the assignee on read. It never changes another condition. Ticket Hold is retired: non-null capacity_hold writes are refused for every
actor and entry point, including bounded releases. Null clearing remains for
recorded dispositions. Historical holds and their reasons replay unchanged;
absent kind is unclassified, never inferred. Priority changes preserve them. Old binaries do
not enforce this contract; the 3.0 migration is one-way.

`startConditions` is the common condition judgment for queue selection, direct
claim conditions and explanations. Legacy explicit direct claims can override
queue-only dates, sittings and dependencies, as before; obstacles and holds
remain claim gates. `selectTickets` is the side-effect-free ready query used by
`explainReadiness`; listTickets still materializes recurring instances first.
Explanations take the real actor and explicit worker route/delivery scope, use
one read snapshot, cap nodes/edges/serialized node bytes, deduplicate shared
prerequisites and disclose cycles, missing nodes and unfinished branches.
The caller follows next_reads with a new root; a bound is never a no-obstacle
verdict. Workflow admission and actual worker capacity remain separate.

## Current UI

The Work UI is React composition of the official shadcn components in
`../shell/src/App.tsx` and `WorkRecord.tsx`; root `UI.md` governs the exact
preset. `src/view.ts` now serves JSON and the shared built application via
`@helmo/core/ui`, including the standalone view and embedded awaiting reading.
The old server-rendered HTML, bespoke CSS and DOM-replacement refresh are gone.
Earlier renderer details below are historical; they describe the behavior to
preserve, not permission to restore that implementation.

`src/friction.ts` is harness friction. `helmo_report_friction` is one
optional call by which an agent notes a tool, permission, harness or context
surprise. `helmo_triage_friction` is the owner's paged inbox, plus link,
dismiss and promote. `helmo-cli friction` reads the same inbox. Reports and
dispositions sit in `friction_reports` and `friction_dispositions`. Neither
appends an event, so a report never advances the seq Rev wakes on, never
touches a ticket and never reaches the operator. Rebuild leaves both tables alone,
like the workflow tables. The writes assert the installation target, as the
workflow-admin writes do, and fence an ended generation. Several things keep
the record honest and bounded:

- **Identity.** The launch is the server-bound generation only. The launch's
  ticket comes from `launch_claims` (or `execution_claims`), kept apart from
  the ticket the reporter names. Anything absent is `{state: 'unknown'}`.
- **Retries.** A retry under the caller's key, or under the derived key of
  reporter, launch, ticket, group and observation hash, replays the stored
  report.
- **Size and volume.** Observations keep at most 4000 bytes, with the
  original's size and sha256. One launch may file at most 20 reports.
- **Groups and triage.** A group is kind plus normalized subject, or the
  summary when there is no subject. Linked and promoted groups leave triage;
  a dismissed group returns when it is reported again.
- **Promotion.** It files through `createTicket` inside the disposition's
  transaction. Repeating it returns the ticket already filed.

`src/notices.ts` is operator notices: a fact an agent wants
the operator to know, pinned to a ticket and kept on the Work page until he marks it
seen. `helmo_raise_notice` (every session), `helmo_notices` (read) and
`helmo_acknowledge_notice` are the MCP face; `helmo-cli notices`,
`notice-raise` and `notice-ack` the CLI's; `POST /seen` the dashboard's. It is
not a standing prompt item or a friction report.

- **Nothing else moves.** Raises and acknowledgments live in
  `operator_notices` and `operator_notice_acks`, append no event and touch no
  ticket field, so no claim, readiness, hold, completion, approval or wake
  cursor changes. A notice may be raised on a closed ticket and outlives its
  ticket closing. Rebuild leaves both tables alone.
- **Append-only.** Triggers refuse UPDATE and DELETE on both tables. One
  acknowledgment per notice (`notice_n UNIQUE`); repeating it returns the one
  recorded. A retried raise replays by caller key or by writer, launch, ticket
  and text.
- **Who clears.** `acknowledgmentAuthority` decides it once. A `rev:` stamp is
  refused whatever kind it states, and the tool is in `UNATTENDED_WITHHELD`. A
  human writes as himself; an attended agent or orchestrator only with
  `relay {acknowledged_by, where}`, shown as `relayed_by_agent`. Seen is never
  approval: `/seen` accepts `{notice_id, seen: true}` and nothing else, behind
  the same operator/nonce/same-origin gate as `/answer` and `/acted`.
- **On the page.** `notices` rides beside `awaiting` in `/api/v1/work`, never
  inside it. The shell draws "For your information" below Awaiting you, in the
  info role with an outline "Seen" button, and nothing at all when none is
  unseen. No per-notice alert is sent.

`src/issues.ts` remains the compatibility reader for historical
`issue_observed` and `issue_disposed` events and `/api/v1/issues`; there is no
Issues page, card, or supported issue write workflow. Existing records are
retained and replayed. `src/incidents.ts` is the active append-only
lifecycle projection. Incident stage is
independent of ticket status: only investigating → mitigated → resolved is
allowed, with containment at mitigation and cause, fix, recovery evidence and
owned remaining work at resolution. Both retain each field's own provenance
envelope; store snapshot reads are side-effect free and accept an explicit
`as_of` for deterministic replay.
An incident opens onto `blankIncident`, so no field is ever ABSENT: Unknown is
a statement the guards can read and the view can render, a missing key is
neither.
`src/view.ts` exposes those projections to the unified listener. Every document
fixes its own `as_of`, names the running commit as `source_revision`, and leaves
the field-level source envelopes intact; incident detail is a projection read,
not a ticket-status interpretation.

`src/forecast.ts` is the pure timing model for Overview's What happens next
reading. Its caller owns admission (the authoritative ready predicate, holds,
gates, limits, available seats) and supplies recorded duration ranges; the model
only schedules one job at a time per owner, lets owners run in parallel, and
respects admitted dependencies. Any missing duration or external prerequisite
makes the headline `range` unavailable rather than inventing hours; `floor` is
the measured lower bound over the jobs it could place, which is the number the
card shows as "at least" when something is unknown. Without that second
reading a live estate holding one unmeasurable ticket would have no honest
number at all, and the widget would decay into a ready-ticket list.

`src/runway.ts` is that caller, and owns the two judgments the model refuses:

- **Admission.** The exclusions restate the store's own ready predicate —
  withheld for the human (`awaiting_human`, a pending action, `needs_human`),
  deliberately held, date-gated, unserved — plus the two the predicate has no
  opinion about: a workstream whose finite budget is spent, and a seat whose
  loop cannot draw work. The first matching reason is the one reported, most
  decisive first, because a card naming two things for the operator to lift argues
  with itself. A recurring TEMPLATE is never runway; the instances it has
  already spawned are ordinary tickets and are counted, which is the difference
  between a bounded forecast and an infinite one.
- **Duration.** `Store.recordedDurations(since)` measures elapsed wall-clock
  time from a ticket's FIRST claim to its close — never from its filing, or a
  record that sat in the backlog for a month would teach the estimator that the
  work took a month. A Store remembers each first claim it has read, exact to
  the newest event seq, and reads only later events after that: the
  first claim is found by parsing event payloads. Tests compare cold and incremental results. `durationBands` groups those samples by ticket type and
  takes the p25–p75 band by nearest rank, needing five samples before a type
  may speak and otherwise falling back to the pooled band. The interquartile
  band rather than the full spread is deliberate: the one ticket claimed and
  left for three weeks is true and is not how long the work took, and letting
  it set the high end hands the operator a LONGER runway than the team has — the
  error that reads as "no need to check in".

The one boundary it will name is a ticket's own recorded blast radius: a claim
authorises work up to `records`, so `sent`/`published` is the step the operator keeps.
That is a field somebody set, not a guess about what the work will need.

`runwaySnapshot(seats)` in `src/view.ts` takes the reading. The seat states come
from the caller because the runtime record and this one may not import each
other — the join lives in the process holding both, exactly as Team now's does.
A `null` seat list is an unreadable roster, not an empty fleet, and the whole
forecast is then `unavailable` with that missing basis named.

`/api/v1/work` serves the request projection and a server-grouped `record`
with every live ticket and the newest 20 terminal rows. Open, one-time work
waiting only for its recorded `not_before` appears in Scheduled, soonest first.
An actual obstacle, legacy capacity hold or stale release handoff keeps it in
Blocked with its date visible. Dependency-only waits appear in Ready (or Scheduled
while future-dated), without changing queue eligibility. Human-request handling
retains its dependency gates. Recurring templates stay in Standing and external
runs stay in motion. A refresh after the date opens reclassifies it from current
state, including any now-actionable sitting; no queue or claim rule changes. `?whole=1` opens the
closed archive one `ARCHIVE_PAGE` (200 rows) at a time, with
`record.archive` carrying `cursor`, `limit`, `returned`, `closed_total` and a
`next_cursor` that is null at the end; `&cursor=N` is the next page and the
application draws both ends of the walk. `?ticket=H-n` includes an older
bookmarked row, which is what keeps a `?whole=1#H-n` link to a deep closed
ticket working now that the archive is paged.
The Work document carries no top-level `records` array. Internal consumers
use `workTickets()` for the ticket list and `resultsSnapshot()` for the
results window. Pass an existing list to the projections that need it
rather than materializing it again.
Overview keeps `records` holding its four area cards and nothing else. The
shaping review found nothing renders them and recommended dropping the field;
the suite then showed why it stays — `teamCount()` inside the `team` card is
Overview's roster failure boundary, because `teamNowSnapshot` reports an
unreadable roster as `unavailable` and the API would answer 200 over a fleet
nobody could read.
`/api/v1/work/tickets/H-n` returns the bounded record (body as a page, beside a
`state_reading`), dependencies and event history on
expansion. Readiness and consent fingerprints remain server-owned. The client
polls at 15 seconds and preserves focus/disclosures, retaining and visibly
marking a last good reading if refresh fails. The browser proof is
`node packages/shell/scripts/verify-ui.mjs` from a built disposable root.


Helmo is the shared work record for a human operator and their agents: tickets
that agents write and the human reads. The human never edits — steering happens in
orchestrator meetings and the read-only view. Product intent:
`helmo-product-description.md`; design rationale: `helmo-v0-design.md`.

## Architecture (src/, ~1.5k lines, zero-dependency philosophy)

Shared installation and qualified-reference mechanics live in `packages/core`.
Every Helmo-family surface accepts canonical `HELMO_INSTALLATION`, then legacy
`ROADMAP_LABEL`, `HELMO_LABEL`, and `REV_LABEL`; multiple set keys must carry
the same value or startup refuses.
Pinned releases accept both the historical three-component layout and C1's one
`helmo` checkout, where this product lives at `packages/work`.

- `store.ts` — the heart: SQLite store (better-sqlite3), append-only event log
  with a global `seq` cursor (Rev's wake signal rides on it), ticket
  materialization, blocking/ready computation, actor validation. Stop
  Cost readings retain their source basis on each spend event. A missing basis
  remains legacy mixed/unknown; a recorded zero remains an observed reading,
  while no cost event is disclosed as not recorded rather than numeric zero.
  Workflow enforcement has an additive, instance-local persistence seam
 : immutable JSON definition revisions plus normalized run, attempt,
  manifest, requirement, decision, admission and terminal-outcome tables.
  Definition insertion rejects empty/duplicate stages, unknown prerequisites,
  cycles, revision replacement and fields outside the enforced schema. Stages
  may declare entry and exit requirement scopes: entry scopes gate admission,
  exit scopes gate `advanced`; the exact exit evidence consumed is retained
  with that outcome, so its later revocation, replacement or supersession
  quarantines the completed attempt and its descendants. A declared scope with
  no requirement row refuses. Existing definitions without scope arrays retain their historical
  entry-requirement behavior. A superseded manifest's decisions cannot support
  a new admission, and retry change evidence must differ mechanically from
  every predecessor input/output subject set; meaningfulness remains review
  judgment. These tables do not alter ordinary ticket
  semantics. The bounded decision seam writes immutable manifests and
  requirements against one definition revision, then records decisions from
  the store-resolved actor only. Requirements bind one exact subject manifest,
  exact actor name + kind authorities, allowed verdicts and optional creator
  independence; mismatched manifests, aliases, self-review and cross-scope or
  repeated revocations refuse. Decision identity is bound when the service
  opens the store from its trusted runtime actor; the decision call and MCP
  schema accept no caller-supplied identity, and an unbound/remote service
  refuses the write. A ticket can bind immutably to an optional
  `workflow_attempt_id`. Ordinary tickets remain unchanged; a bound ticket can
  enter execution only through one store-side admission transaction.
  Create-in-progress, claim, handoff, decision-answer resume and action-report
  resume all read the exact definition, stage prerequisites and current scoped
  decisions, record the admission, mark the attempt running and commit the
  ticket event under the same IMMEDIATE lock. The `launch-admit` CLI command
  applies that transaction before Rev starts a model session, returns ordinary
  ready work without synthesizing workflow state, and binds a workflow
  admission to one idempotent launch id. Missing, revoked/stale and failed
  requirements are returned as separate structured arrays. A racing revocation
  commits first and is observed, or the admission commits first; no queued
  snapshot can authorize the later write. Retry/outcome and invalidation
  behavior are separate from admission. See WORKFLOW-ADMIN.md for administration. Recovery uses these commands:
  `launch-receipt` resolves both immutable identities and expands only the
  captured requirement/manifest/decision evidence; `launch-revalidate` checks
  that exact authority and the attempt's complete current same-revision
  requirement set under one IMMEDIATE snapshot; and `launch-quarantine`
  idempotently invalidates only that exact launch attempt. Missing, mismatched,
  corrupt, superseded, or revoked evidence fails closed. The guard makes terminal
  outcomes mutually exclusive and idempotent, and permits only rejected or quarantined attempts
  to create a new evidence-bound successor which must pass fresh admission.
  `launch-claim` supports parallel workers on one accountable seat: the
  same admission plus an exclusive ticket claim and a durable per-launch
  receipt, committed together, so two workers sharing a seat cannot select the
  same candidate. It is a separate command rather than a widening of
  `launch-admit` because it must be written BY the worker — the exact
  accountable agent name with a supervised session — while `launch-admit` is
  written by the harness under its own identity; an installed harness calling a
  claiming `launch-admit` is refused, which Rev reads as a denied launch for
  every workflow-bound candidate. Exact replay returns the stored receipt; a
  changed worker, session or scope refuses. Both commands admit through one
  shared rule, so a candidate released back to the queue cannot draw a second
  workflow permission under a new launch id. `--project` narrows selection to
  one scheduling lane; `--tickets` to an exact allowlist, which is
  what keeps two workers in the SAME project off each other's tickets. Every
  readiness gate still applies inside it, and resuming held work outside it
  refuses with `launch_claim_scope_conflict`. `--exclude-tickets` is the
  complement, for the role's worker with no allowlist: the tickets its
  siblings' allowlists own. A claim takes one or the other, never both.
  The launch id is the claim's **generation**, and ownership is enforced, not
  advised: siblings share the role name, so a name check alone let worker B
  close A's ticket. `execution_claims` holds (ticket, session, generation);
  only that exact attempt may change status, edit, hand off, return or record
  completion. A same-name sibling, a legacy session with no generation, or an
  agent `takeover` gets note-only; humans and orchestrators keep routing.
  An ordinary in-progress claim can be reopened with a concrete `obstacle`
  in one update, or linked to a real prerequisite. New ticket Hold writes are
  refused. Foreign-claim checks still apply; workflow-bound claims retain their
  admission and cannot use the ordinary reopening path.
  Leaving in_progress retires the generation in `retired_generations`, and
  `append` refuses any write by a retired one. The owner repeating `status:
  in_progress` is a checkpoint, not a release, and keeps its claim;
  an explicit handoff (even to the same seat), a release or a real assignee
  change still retires the writer. Tickets stranded by the earlier behaviour
  are reopened only by `missing-claim-inspect` / `missing-claim-reconcile`:
  inspection is read-only and admits just that strand (absent claim, latest
  launch receipt and retired generation `status:in_progress` for the same
  generation, a same-owner in_progress-to-in_progress checkpoint event, and no
  workflow, hold, human, date or dependency gate). Reconcile requires the
  runtime actor and fresh Runtime proof, recompares ticket version, event
  sequence and the worker's latest launch in an IMMEDIATE transaction, and
  appends one OPEN transition keeping the reservation, acceptance and the old
  retirement. The next normal launch claims it; the old writer stays stale. A replayed receipt whose claim
  is no longer that generation's refuses (`launch_claim_stale`) rather than
  re-authorizing dispatch. A new generation of the same session resumes the
  worker's held ticket first (`resumed: true`), retiring the old generation so
  an orphaned child is fenced; held work outside the requested scope refuses.
  A workflow-bound resume revalidates the admission its first launch consumed
  and names that launch as `admission_launch_id`, the pair the harness
  revalidates and quarantines by. If that authority no longer holds,
  the claim ends and the ticket goes open with `needs_human`, and the worker
  draws its next ticket: a spent launch admission cannot be admitted again,
  so refusing would wedge the worker on it forever.
  A held ticket with a future `not_before` is not resumed: the claim
  ends, the ticket goes open still reserved to its assignee, and the worker
  draws its next ticket; the gate opening is the wake and the ordinary claim
  takes it. Workflow-bound held work is excluded, for the same spent-admission
  reason, and keeps resuming.
  `--lane` replaces both lists for a worker serving a lane: a ticket's
  nullable `lane` column routes it to that worker on its next poll with no
  roster edit. A claim without `--lane` takes only lane-null tickets, so lane
  work never falls to the general worker, another lane, or a pre-lane caller.
  The lane is ANDed over the routed-ready clause (assigned work is claimable
  across workstreams), not in place of it.
  `lane` joins the receipt scope only when passed, so lane-less receipts stay
  byte-identical to earlier ones and replay. Resume refuses a held ticket
  whose lane differs (`launch_claim_scope_conflict`, now naming the lane).
  An update refuses a lane change while an execution claim holds the ticket
  and it stays in_progress; the holder's release may set the new lane in the
  same call. Handoffs and relabels leave the lane alone, and a recurring
  template's instances carry its lane. `wake-check --lane L | --no-lane`
  narrows the wake to the same set; without either it keeps the whole queue
  for seats that do not claim by lane.
  A server whose `HELMO_ACTOR` carries `generation` is supervised:
  `writingActor` refuses caller-stated name/kind/session/generation that
  conflict and inherits omitted ones; outside it a stated generation refuses.
  Session is server-bound even without a generation: all MCP and CLI
  writes inherit the server/launcher's stamp, including its absence on an
  unstamped attended or remote server. A conflicting caller session refuses
  before the store is reached; truthful caller model/version remain intact.
  Explicitly named installations claim `meta.installation_name` atomically
  with their first event. Every writer, including a derived one, must match
  that claim; the path-derived `dev.helmo[.*]` name and shared `dev.rev[.*]`
  name are aliases only when the resolved home derives that exact pair. Other
  names refuse; reads remain available. Derived-only stores do not claim a
  durable name, preserving single-install use.
  discipline: workstream steering (budget_usd + seat, human/orchestrator
  writes only, evented as `workstream_set` under `ws:<name>`; numbers and
  names only — see the roadmap seam
  below) and the ready-
  queue triage rule — a ticket is withheld from its own filer's ready queue
  until another actor touches it (scheduler instances are judged by their
  template; scheduler and `spend` events never count — clock and meter are
  not judgment), so an agent’s queue is never fed solely by that agent.
  The claim path enforces the same rule for agent actors — takeover
  never bypasses self-triage; create-with-in_progress stays legitimate.
  Mangled-write gate: free-text fields carrying tool-call parameter
  markup are rejected at the door — that markup is the signature of a
  mis-serialized call whose later fields would be silently swallowed;
  deliberate quoting must break the tag. Date gate: a ticket carrying `not_before` is
  withheld from every ready queue until that instant and reported alongside
  `awaiting_triage` under `gated`, with its release date — withheld, not
  hidden. A queue reader does not need to open the ticket to see the date.
  The gate does NOT block the claim: a human, or an agent with cause,
  can still work it early — the queue's job is to stop offering, not to
  forbid. It also does not touch `scopeChangedSince`, deliberately: a gate
  opens on a clock tick, not an event, so a wake suppressed on gated tickets
  would never fire when the date arrives. Capacity holds are the separate
  deliberate-spending gate: reason, authorization provenance, and a concrete
  reconsideration condition travel with the ticket. Held work remains visible
  under `capacity_held`, but is excluded from ready/wake counts and direct
  claims until a separate recorded update releases it; priority is unchanged.
  A later priority change releases the hold so changed urgency cannot remain
  concealed by an older spending judgment. A finite manual batch leaves that
  hold in place and adds a release carrying a shared batch id, expiry, stop
  conditions, and operator reserve. Only tickets explicitly given that release
  become ready; expiry makes open work held again without disturbing work
  already claimed. Date/dependency/human/reviewer gates remain independent.
  Human sittings are typed separately from questions: an open ticket
  with `needs_human` stays open, is withheld from every agent ready queue and
  reported under `with_human`; both Helmo readings place it below questions in
  “Awaiting you” — but only while the operator can actually reach it. An open
  blocker, a future `not_before` or an active capacity hold is the primary
  status, and the sitting falls to Blocked as a later step behind it:
  "if something is blocked and will need me after it is blocked, the block is
  the primary status, not the waiting for me". A live bounded release restores
  it, as does the last blocker closing; none of this clears its human-needed
  state. This is presence needed, not a decision waiting for relay.
  A question in `awaiting_human` is not demoted this way even with an open
  blocker: answering it is how the operator clears the block, so it stays where
  he can act on it.
  An answer records the operator's decision. `answerTicket` refuses callers
  with a server-bound `rev:` session, regardless of the caller-stated actor
  kind. An attended relay may carry its own session stamp and is still allowed.
  An unattended caller can withdraw its request rather than answer it.
  `lastAnswer` marks agent relays. The `agent_relayed_answer` hygiene check
  reports who relayed the answer, the session, and whether that actor shaped
  the ask. A disposition applies to that occurrence, not a later relay.
  A caller that is about to return a concrete external operation may name an
  immutable `operation_manifest_id`. An operation manifest is complete only
  when it fixes target, recipient, tenant, data class, visibility, cost,
  effect, test-tenant evidence and registry-recipient evidence. If the exact
  operation is a verified test tenant and registry recipient using synthetic
  data, private visibility, no cost and a non-destructive effect, and a
  trusted, unrevoked workflow decision with scope `test_authority` stands on
  that exact manifest, Helmo records
  `human_return_covered` and leaves the ticket open instead of spending a
  human decision. Missing, changed, revoked or failed evidence follows the
  ordinary `awaiting_human` path. The manifest is authority for the described
  act only; it does not turn missing deployment or provider preparation into
  a permission question.

  `needs_human` is that sitting's one line, not a flag: it takes the
  string saying what the sitting is for and roughly what it costs him, stored as
  `sitting` and rendered as the card's ask; `false` clears both, and
  `sitting_with` alongside it names the agent to sit with and clears
  with them. A genuine `resume` answer on a ticket carrying both a question
  and a sitting completes that one operator interaction: the answered
  event records `clear_sitting` and clears all three, leaving date, dependency
  and capacity gates intact, and a current release handoff's sitting (which
  has its own lifecycle) untouched. Replay applies the same transition, and a
  one-time migration clears a sitting an earlier answer left behind only when
  that answer is newer than the event that marked it. A bare `true`
  is refused, the way `return_to_human` refuses a return with no question — a
  marker with nothing to say drew a row that read like backlog, and five
  sittings went unnoticed. The line is a field and never the body's first
  paragraph: across every ticket that carried the marker, that paragraph was
  "why this exists" background, so scraping it prints the wrong thing
  confidently. Each of the three renders as its own hero card, and each NAMES
  its kind in words beside a glyph and a hue, because colour alone cannot carry
  three meanings to a reader who has not learned the palette: a
  decision is `.qcard` in amber with Ratify and its offered choices, an action
  is `.acard` in rust with "I've done it" and nothing that could read as
  approval, a sitting is `.scard` in blue naming `sitting_with` and carrying no
  control at all — the response to a sitting happens in the sitting. They are
  drawn in ascending cost to the operator: a word, his hands, his diary. The
  section splits `awaiting_human` on whether `action` is set rather than on the
  status, and everything that is not an action takes the decision path, so a
  row awaiting him with no readable request draws a card saying so instead of
  being counted in "awaits you" and drawn nowhere.
  A decision, an action and a sitting are distinct requests. The sitting
  marker is not an authorization or an assertion about operator presence.
  An action sits on the `awaiting_human` axis, because a pending request with
  the claim released is what that status means. The one stored request column
  carries `kind`; a request without one reads as the decision it was, so no
  existing row is rewritten or reinterpreted. `Ticket` splits that column into
  `question` — the pending decision, unchanged in type and meaning — and
  `action`. External `get_ticket` consumers therefore keep the old decision
  shape. That split is what stops a reader knowing only
  about questions from offering Ratify on an action. `questionFingerprint`
  names its fields rather than serialising the request, so `kind` did not move
  the hash a dashboard built before kinds already drew. The dashboard answer
  route accepts either the old `{ratify: true}` or one letter produced by
  `presentation.ask`; it resolves that letter against the current stored
  options after checking the fingerprint. Labels, free text, invented letters,
  mixed answers and resolution changes are not an input shape, so exposing all
  offered choices does not permit arbitrary record writes.
  `requestAction` requires `why_human`: an asker who cannot say why their own
  hands will not serve owes a decision instead. `reportAction` takes what the
  operator did and nothing else — no resolution, no chosen option — so by shape
  it resumes the work to the workstream seat but can never close a ticket,
  grant anything, or stand in for an agent's later verification. The two paths
  refuse each other rather than discarding the pending request: answering was
  once the only route and would have set `question = NULL` over the action.
  The dashboard's cards landed first, deliberately: no tool or CLI
  door reaches either method yet, so no action request exists in any store —
  and had a door landed first, a pending action would have reached a renderer
  that drew nothing for it. `helmo_request_action` / CLI `action` now create
  that request; `helmo_report_action` / CLI `action-report` record a completion
  reported in conversation without asking for a second dashboard click. Create
  and update expose `sitting_with` beside `needs_human`; the decision door tells
  an asker whose question has no form-actionable recommendation to name that
  sitting and agent instead.
  Attended claims: an agent actor with no `session` — a desk session, a
  remote MCP caller — claims, or creates work `in_progress`, through the same
  path as a loop, under its true identity. The desk-claim guard that
  refused this unless the ticket was marked `needs_human` is removed: it made
  operator-directed work fake a loop session or assert a sitting it did not
  need. Every other claim rule still applies unchanged — reservation and
  holder, self-triage, capacity holds, pending human requests, workflow
  admission — and blockers and date gates still keep the work out of every
  ready queue. Absence of a session only means the claim carries no worker
  generation to fence later writes with.
  Ready routing rule: in a
  caller's ready queue a workstream filter scopes only the unassigned pool —
  a ticket assigned to the caller is ready wherever it lives. ANDing the
  filter over the assignee clause left cross-workstream assignments invisible
  to rev loops forever: the wake fired (scopeChangedSince ORs the same
  clauses) while ready said 0. Releasing a claim keeps that routing:
  `status: 'open'` drops the claim and leaves the assignee standing, so a seat
  that puts unfinished work down finds it again next session. Returning to the unassigned pool is explicit:
  `handoff_to: ''`, spelled the way `project`/`not_before` already clear.
  Workstream seats: a workstream may carry a `seat` — operator
  steering like the budget, set by `workstream-set --seat` — and every
  unassigned filing in it, recurring instances included, is reserved to that
  seat at creation. Clearing a named receiver, resuming a human-returned ticket,
  or moving unassigned work into a seated stream applies the same default; the
  recorded assignment makes replay exact. An explicit assignee on a recurring
  template is deliberate instance routing and wins over the stream default;
  assignee-list reads omit the template itself and return its spawned instances,
  because the route is not a reservation of the standing work. The reason is the loop
  side: a Rev loop draws only from its bound workstream’s pool plus tickets
  in its name. Unassigned work is unreachable if no loop can serve its pool.
  Seats do not bypass self-triage — the filer’s own ticket still waits
  for another actor's touch. Hygiene reports `unseated_pool` once per stream
  that has unassigned open work and no seat, counting only work a seat could
  actually run: a pool entirely held for capacity or gated to a future date is
  withheld from every loop for a stronger reason, and asking for a routing
  decision there is a demand on the operator he has already answered.
  Both gates are self-clearing, so the finding returns on its own. `seat: ''`
  clears it. Templates
  themselves stay unassigned. Routing applies when an instance is spawned.
  Human direction relayed by an orchestrator is judgment even when the relay
  carries the same agent name that filed the ticket; otherwise the
  name-only self-triage check makes the operator's recorded answer invisible. A
  refused self-claim names `helmo_hygiene`'s `awaiting_second_eyes` route; the
  finding is limited to untouched work reserved back to its creator, because
  a different assignee can already draw and judge the ticket normally.
  Budget zero is the explicit uncapped sentinel: measured spend remains
  disclosed, `remaining_usd` is null because no finite remainder exists, and
  pressure checks leave runnable work runnable. Positive budgets retain finite
  remaining arithmetic and exhaustion guidance.
  Installation leader and self-triage setting: store meta
  `leader_actor` (`leader --actor-name A | --off`) exempts that agent's own
  filings from the self-triage rule; meta `self_triage = 'off'`
  (`self-triage --off | --on`) lifts the rule for every filer, and tool
  descriptions follow it at server start. Both are unset by default. No
  agent names itself leader; naming, replacing or clearing one needs a caller
  writing as an attended session or a human, and the self-triage setting
  changes only for a caller writing as the leader, an attended session or a
  human. Those two gates compose: naming the FIRST leader of a store
  that had none was once open to a supervised worker, so one loop named a
  second loop leader and that leader, exempt by the grant it had just been
  handed, lifted the rule installation-wide with nobody attending. Naming the
  leader IS the grant, so it is held to the bar of the check it exempts from.
  Say "writing as" and mean it: `supervised()` reads `actor.kind` and
  the `session` stamp, and the caller supplies both — a loop passing
  `--actor '{"name":"x","kind":"human"}'`, or an env actor with no `session`,
  satisfies either gate in one step. That is Helmo's standing trust model,
  where store access IS write authority, not a hole these two settings opened;
  what the gates buy is that the ordinary path does not lift a check by
  accident. The claim the docs and the refusals may make is therefore about
  this code path, never about a boundary the store enforces.
  Because the gates cannot be the whole answer, the RECORD is. Both
  setters append an event — `leader_set` and `self_triage_set`, under the
  pseudo-ids `installation:leader` and `installation:self_triage`, carrying
  actor, instant, `from`/`to` and the caller's asserted `supervised` flag —
  where before they wrote `meta` alone and left zero events, so nothing could
  say who lifted a guard or when. Re-asserting the standing value records
  nothing. Going through `append` also fences these settings behind the
  retired-generation check every other write path already sits behind.
  `settingProvenance('leader' | 'self_triage')` reads the latest of those
  events — actor, `writing_as`, instant, `from`/`to` — and both `leader` and
  `self-triage` print it as `set_by`, so reading a setting answers who set it;
  it is null where the standing value never went through Helmo, which is
  reported as unattributable rather than guessed at.
  Hygiene then reports `self_triage_off` and `leader_named` for as long as
  each state stands, naming the actor that set it, so the operator sees a
  removed check on the dashboard instead of having to run the CLI. Both are
  installation-level findings carrying no `ticket_id`, and
  `hygiene-dispose` refuses them by name: they clear by restoring the rule or
  clearing the leader, not by acknowledgement.
  Seat holds: `seatHolds`/`seat-check`
  reports each in_progress ticket in a name with the actor that claimed it —
  the claiming actor's `session` stamp is how rev's same-seat guard tells a
  loop's own mid-flight work from a desk session sharing the crew name.
  Product acceptance is a second, explicitly invoked read over that
  event log: `product_completed` names immutable full `repo@commit` refs and
  their authors; `acceptance_verdict` records a non-author PASS or FAIL against
  exactly the latest refs. A new completion makes every older verdict stale.
  A `product_completed` may also carry `owner_assurance`, the owner's own
  statement for an offer with no reviewer to judge it; it projects as
  `owner_assured`, which is not `accepted` and is not a hold.
  The projection itself lives in `acceptance.ts`, not here, because the replay
  that gates its rollout has to run the real decision rather than a copy.
  Ticket status and type are deliberately outside this calculation, so generic
  reviews can close normally and neither `done` nor prose saying PASS can stand
  in for product acceptance. Both events may be appended to terminal tickets;
  they never reopen or rewrite history. A release that genuinely needs the
  operator uses the separate `release_handoff_recorded` event. Its ticket
  projection binds the manifest and receipts to exact technical and clearance
  completion/verdict sequences; any later completion or verdict makes the
  projection stale and clears the sitting it created. A generic clear does the
  same at its own event; a later generic sitting is ordinary actionable work,
  even though the stale receipt remains visible. A current handoff is an
  actionable sitting whose card reads its immutable decision and seat rather
  than mutable generic fields. A stale one with no later sitting is withheld
  from the operator section, returned to agent-ready routing, and shown as
  blocked with the event that moved. The store door also requires one of the
  four named authority-exception prefixes and exact equality between manifest
  refs and the technical completion refs. The atomic writer is the CLI's
  `release-handoff` command; an installation’s
  checked publishing handoff is its only caller. Generic MCP create/update
  schemas expose no release-handoff field. Caller identities and authors are
  provenance assertions, not authenticated identities. Body edits have two
  preserving modes alongside deliberate whole-field replacement:
  `body_append` adds exact text, while `body_patch` replaces one unique literal
  anchor and refuses a missing or repeated anchor before an event is written.
  Terminal tickets remain closed state: `updateTicket` accepts only append-only
  notes and evidence on them; every other field still refuses without changing
  the record.
- `tools.ts` — the MCP tool surface, registered identically by both entry
  points below. **Tool descriptions carry the behavioral contract for
  every agent** (triage duty, evidence rules, question quality); treat
  description edits as seriously as code — they are guidance-as-deployed, and
  they live here and only here so local and remote agents can never drift.
  The return contract also treats an ownership/scope refusal from one tool as
  evidence about that tool only: agents must resolve supported contribution or
  maintenance routes and finish team preparation before escalating a concrete
  human remainder, without widening that route into merge, publication,
  sovereign writes or scanner bypass.
  Every tool's arguments go through `strict()`, so an undeclared key is refused
  during validation instead of stripped: handed a raw shape the SDK
  wraps it in a plain object, and `capacity_hold` on a create or a misspelled
  `projekt` returned a new ticket ID with the field quietly unset. The refusal
  happens before the handler, so the record is untouched — and `tools-surface`
  fails if any tool is left off the rule. It is the same rule `cli.ts` enforces
  over its flags; a strict schema also publishes `additionalProperties: false`
  in `listTools`, which is what an agent reads before it guesses at a field.
   `helmo_withdraw_human_return` is the non-consent recovery path for a mistaken
  escalation: it revision-checks the exact pending request, appends a distinct
  event, preserves prior answers and holds, and requires an explicit recovery
  owner before reopening preparation. `getTicketState` serves the fingerprint
  it checks as `question_fingerprint`, for questions and actions.
  The owner must be the current non-human
  caller or a non-human actor recorded active in the last seven days; otherwise
   the write refuses atomically and leaves the pending question intact.
- `server.ts` — Work-only compatibility MCP stdio entry (local agents; thin wrapper over tools.ts).
- `unified-server.ts` — the primary `helmo mcp` entry: opens both stores and
  registers Work and Roadmap's unchanged tool builders on one stdio server.
- `remote.ts` — MCP Streamable HTTP entry: same tools, for remote
  agents reaching Helmo through the installation MCP gateway (OAuth front door) over
  cloudflared. Binds 127.0.0.1:4401 (`HELMO_REMOTE_PORT`), refuses to start
  without `HELMO_REMOTE_TOKEN` (min 24 chars) and 401s anything not bearing
  it — the tunnel is never trusted alone. Stateless per-request servers,
  POST-only. No `HELMO_ACTOR` fallback on this path: remote writes must carry
  a truthful per-call actor or be rejected.
- **Write through Helmo.** Use the CLI or MCP server for writes. Direct
  database changes do not create the events required for replay.
- **`purge-orphan` is the only sanctioned deletion**, and it is deliberately
  narrow: it removes a ticket row ONLY if the event log has no events
  for it. That is the whole safety property — a row with no events is not a
  ticket, it is a write from outside, and removing it takes nothing from the
  log. A row with even one event is refused, at any bar; history is not deleted
  here. It requires `--confirm` and prints the removed row so the deletion can
  be audited. Use the guarded command instead of editing a database directly.
- **Ids: the table gets a vote**. `mintId` takes
  `max(next_id, highest existing H-n + 1)`. Trusting the counter alone made a
  single already-issued id unrecoverable — the INSERT collides, the transaction
  rolls back, the counter rolls back with it, and the same id is minted forever.
  That can also block `wake-check` when it materializes a recurring instance.
  A counter behind the table is
  reported to stderr and surfaced by the `orphan_ticket` hygiene check — a row
  with no events was not written by Helmo, and repairing someone else's write
  is a human's call, not this store's.
- `cli.ts` — programmatic writes for non-MCP callers. Reject unknown flags,
  missing required flag values, and unexpected values on boolean flags.
  Use `--flag=value` when a value itself starts with `--`. Internal accessors
  also reject flags that the command does not declare.
  The help text needs to list every flag a command accepts. `cli.test.ts` runs the real
  binary with no arguments and checks each command's own usage BLOCK — its line
  plus the indented continuation lines under it — against the table, so a flag
  explained in prose below the synopsis counts and one named under a different
  command does not. The table moved to `cli-flags.ts` for it: `cli.ts` runs on
  import, so nothing could read the table from there.
  There are still fields
  the MCP surface takes and this one cannot (`capacity_hold`, `confidence` on
  create, an edge); the refusal now says so instead of dropping them. Rev uses
  it for wake-checks, escalations, and spend write-back (`record-spend` +
  `actor-tickets`; their optional `--session` filter lets Rev isolate
  its stamped loop session from desk work under the same actor name;
  `actor-activity --advancing` answers "did this
  actor MOVE anything" — a note-only update is excluded, because a harness
  that counts "still blocked, nothing to do" as production re-certifies its
  loop as busy and buys another iteration; so is bare claim motion — a
  claim or release between open and in_progress whose diff holds nothing but
  that status and an assignee that is unchanged, the writer's own or cleared,
  because a pool launch claims before its session runs; `actor-spend` lets the meter net out what the agent
  self-reported so a session lands in the totals exactly once; it carries
  the same session filter — negative
  spend events are reconciliations, keep accepting them; `by_ticket` lets the
  meter offset each self-report). `record-spend` floors a total
  at zero and marks the event CLAMPED — a negative total is bad arithmetic
  upstream, never a record. `spend` events are
  bookkeeping, not motion: they accept terminal tickets and never touch status
  or updated_at. `answers --since-seq N [--session S]` replays recorded
  answers from a cursor and returns `max_seq` from the same read, so a caller
  advances its checkpoint without a second query.
  `verdicts --since-seq N [--actor A] [--workstream W]` is the same replay for
  the other write that can let work through unread: an acceptance verdict is
  recorded in the reviewer's name by a caller-supplied actor, so every one is
  shown back to the reviewer it names. Oldest first, `max_seq` from
  the same read, `note` truncated like `answers`. The join to tickets is a LEFT
  one on purpose — a verdict whose ticket row has been deleted underneath it is
  the loudest thing this read can find, and an inner join would make the tidiest
  forgery the quietest. `--actor` here is a reviewer's NAME, not the identity
  JSON every other command reads from that flag; an identity passed by habit is
  refused rather than silently matching nobody.
  The Store's bounded `newlyReadySince` read supports the event-driven half of
  wake-check: it intersects the canonical current-ready set (up to 1,000 IDs),
  plus executable in-progress work assigned to the caller, with readiness-causing
  events after the cursor and date gates that crossed after that event's
  timestamp. Held work participates only in this edge calculation, never the
  open claim queue. Indexed event queries cover direct route /
  gate changes, removal or closure of blockers, clearing a human sitting,
  every way out of `awaiting_human` (a resume answer, a withdrawn ask, a
  reported action), and
  moving unassigned work into the watched stream, and moving an open ticket
  into or out of a lane; notes, spend, unrelated close-out, and
  self-filed untouched work cannot enter through that intersection. A note is
  the one exception, and only on a claim the caller itself holds: such a claim
  is never ready and a claim kept waiting on review has no blocker to close, so
  another actor's `updated`, `acceptance_verdict`, `answered` or `acted` event
  on it is an edge. The holder's own writes, the scheduler's, links and
  spend stay quiet — a pass cannot wake itself — and notes on work the caller
  does not hold remain inert. The first
  non-meter touch by another actor (or a human/orchestrator relay) is also an
  edge: it releases self-triage for the filing or its recurring template;
  subsequent notes stay inert. `wake-check`
  exposes both sets as `ready_ids`/`ready_count` and
  `newly_ready_ids`/`newly_ready_count`; Rev uses the edge for immediate wakes
  and the current set for periodic reconciliation. A blocker or gate opening
  on the caller's in-progress work is therefore a one-shot wake too.
  Existing `max_seq`, `held_count`, and `changed_since` fields remain compatible
 .
  All of it comes from `Store.wakeCheck`, one IMMEDIATE transaction over one
  ready read. Assembled as separate statements it was not one snapshot: each
  took its own WAL view, and a handoff committing partway through appeared in
  some fields and not others — rev logged a wake whose line read `ready=0`, and
  a `max_seq` read after the ready set can send a seat back to idle at a cursor
  past the handoff, which is the wake lost outright. Anything added
  here belongs inside that transaction, derived from the ready set already in
  hand rather than re-queried.
  `acceptance-check --ticket H-n --refs '["repo@<40hex>"]'` is the release
  process seam: it exits zero only when an independent PASS covers that exact
  manifest. `product-complete` and `acceptance-verdict` record the two halves,
  and `product-complete --owner-assurance` records the third answer, for the
  offer with no reviewer to judge it. `owner_assured` exits NON-zero
  here with every other non-accepted state, deliberately: whether an owner's
  own assurance suffices is the reading gate's policy, and an exit code here
  would answer it for every caller at once.
  `acceptance-holds --repo R | --refs '[...]'` is that gate asked by COMMIT
  (`Store.unresolvedCompletions`, `helmo_acceptance_holds`), for the caller who
  holds a branch head and no ticket id: it exits zero only when no recorded
  completion is still pending or failed on those refs. An installation publication gate
  had no such read and enumerated the tickets that could be holding one —
  every live ticket, every ticket the outgoing messages name, one dep hop out
  of those — around 45 reads per push, and still blind to a completion on a
  terminal ticket that no message names and no edge reaches.
  One bounded query over the `product_completed` events finds the candidates;
  the decision on each is `productAcceptance` itself, so the two reads cannot
  disagree. A repo is matched as an exact prefix, never a LIKE: a ref's repo
  part is `[^\s@]+`, which admits `%` and `_`.
  `acceptance-coverage --refs '[...]'` is the half that read cannot answer
  (`Store.acceptanceCoverage`, `helmo_acceptance_coverage`): holds
  returns only `pending` and `failed`, so an ACCEPTED review and a commit
  nobody ever offered are one empty answer. A gate that requires an
  affirmative review must not treat that silence as proof.
  Coverage answers per asked ref: the tickets whose CURRENT completion names it
  with their state and each reviewer's own standing verdict, the tickets that
  named it only in a superseded offer, and an empty list for a commit nobody
  offered. It always exits zero: how many reviews a destination requires is the
  caller's policy, which keeps one pass
  sufficient here. The standing-verdict rule is `standingVerdicts`, exported
  from `acceptance.ts` and used by both reads, because a second derivation of
  whose verdict stands could disagree with the state printed beside it.
- `view.ts` — the dashboard at :4400. The page carries no general record data entry (agents write
  the record), but answering an awaiting_human question is operator steering
  — via POST /answer through
  store.answerTicket with a human actor named by HELMO_OPERATOR (unset =
  fully read-only; the env var is the deliberate switch). There is
  a second, and only a second: POST /acted (`acted.ts`, `test/acted.test.ts`)
  records that a pending ACTION was carried out. It stays a separate endpoint
  rather than a branch of the first so neither endpoint needs to accept
  free text. Its whole payload is `{ticket_id, done: true,
  action_fingerprint}` — it cannot carry an answer, a resolution, a chosen
  option or any words, so the `did` it stores is written by the route: it says
  the report came from the dashboard with no words added and quotes the request
  as asked, which is the most a click can honestly claim. Both routes are gated
  against browser CSRF: JSON content-type + a custom header force a
  preflight the server never answers, Origin/Sec-Fetch-Site are checked when
  present, and a per-boot nonce the page carries must be echoed — friction
  against a forged one-liner, NOT a wall against local agents (same-user
  box). The route itself lives in `answer.ts` so its
  refusals are testable without a socket (`test/answer.test.ts`). It can
  record only an answer the current decision card itself offers:
  the old `{ticket_id, ratify: true, question_fingerprint}` remains the default,
  and `{ticket_id, choice: <letter>, question_fingerprint}` selects from the
  stored options through `presentation.ask`'s shared lettering. The
  free-text/resolution payload of the removed form stays gone, because a
  route reachable from the phone that can close or cancel a ticket as the operator
  is a capability the UI's shape does not narrow. The
  fingerprint (`feed.questionFingerprint`, carried in `asks.fingerprint`) is
  the ask the clicker was looking at; `answerTicket` re-checks it INSIDE the
  write transaction, so a card answered and re-asked while it sat on a phone
  cannot answer the new question in the human's name. A response outside the
  offered set is still a meeting. Dashboard answers render marked as such. Everything else
  stays disclosure toggles and evidence links; add no other write affordance. Shows the
  needs-grooming strip from `store.hygiene()` — the deterministic
  record checks `HYGIENE_CHECKS` names. `awaiting_second_eyes` makes every currently ready,
  self-filed ticket visible store-wide until another actor judges it; this
  closes the gap where reservation to the filer hid the work from both the
  filer and the cultivating seat. `silent_assignee` watches unblocked
  open reservations whose assignee has written nothing for 7d or never —
  typo/rename/retirement in one rule. A live blocker already explains the lack
  of motion; when it closes, an untouched reservation becomes visible to the
  check automatically. Findings are also queryable via
  `helmo-cli hygiene`; hygiene is judgment-free
  by design, the judgment half of cultivation stays human or agent.
  that judgment has a recording surface: `helmo-cli hygiene-dispose` writes an
  evented, append-once disposition for a finding on a TERMINAL ticket and the
  sweep stops re-reporting it. Open tickets clear by being acted on, so
  dispositions there are refused — with one exception, `spend_anomaly`
 . Every other check reports a state that either holds or does not,
  and masking one on live work could hide a real problem indefinitely; spend
  is a number that only grows, and "this cost is accounted for" stays true
  until the number moves. So a live acknowledgement records the figure it
  answered for (`hygiene_dispositions.at_cost`) and the finding returns on its
  own once the ticket has cost `SPEND_ACK_REGROWTH` times that — then it can
  be acknowledged afresh, which is the one case where the row is updated
  rather than appended. Without it a long-lived blocked ticket that trips the
  check re-surfaces every sweep, and each re-reading is itself metered onto
  the ticket. A free-text note does not change the check's state.
  The `done_without_evidence` check exempts question tickets the human closed via
  helmo_answer_ticket — the recorded answer is the closure evidence.
  Both halves are available to loop agents as `helmo_hygiene` and
  `helmo_dispose_hygiene_finding`; they need neither shell access nor a second
  path into the store. `spend_anomaly` compares one-off tickets only: recurring
  templates accumulate every run's cost indefinitely, so they are neither
  candidates nor peers for a per-ticket norm. `unaccounted_work`
  lists every startable open ticket carrying no `project` tag, no
  `obj:OBJ-n` label and no stream that accounts for itself (`security`;
  recurring instances, whose template holds the why) — so a sweeping agent
  starts from a list instead of reading the queue. It judges nothing further:
  whether the accounting is honest, and how it sits against roadmap status,
  is the sweeper's call from a roadmap Helmo deliberately cannot see. The
  finding clears the moment the ticket is tagged, labelled, held, returned to
  the human, blocked or gated.
  Ready and Blocked are the queue's reading, not a second one: a
  ticket is offered only when no open blocker, no future `not_before` and no
  active capacity hold stands in front of it — and a hold is lifted only by a
  bounded release that has not expired, exactly as `store.ts` tests it at the
  queue and at the claim. Held work falls to Blocked carrying its reason as a
  badge: withheld, not hidden. Applying the same check prevents the dashboard
  from offering work that the queue withholds.
  `test/view-ready.test.ts` drives the whole page across indefinite holds,
  live and expired releases, date gates, dependencies and sittings.
  The same three gates decide "Awaiting you". A sitting standing behind
  one is drawn under Blocked, where the badge order puts the impediment first
  and the sitting last as `🪑 then a sitting`, with its line retained inside the
  row. It is also what stops a held sitting vanishing: it was excluded from the
  operator queue for being held and from the agent sections for needing a human,
  and `view-section.test.ts` had recorded that absence as if it were the rule.
  `test/view-blocked-sitting.test.ts` drives the operator's whole matrix: one
  and several prerequisites, a blocker clearing, a date gate, a hold, work that
  is genuinely his now, an unanswered question, and a terminal record.
- `presentation.ts` — the dashboard's shared presentation rules: actor marks,
  option letters, question fingerprints, and the bounded terminal tail.
  `view.ts` owns the only reading. The estate shell frames that HTML whole at
  `/s/helmo-view/` and embeds its `?section=awaiting` section on the landing;
  it does not fetch, redraw, or interpret Helmo tickets. The same
  question renderer, per-boot answer nonce, relative ratification route,
  refresh behavior, and CSS therefore serve both places.
  The section's body and hero expose `data-count`; while framed, it posts
  `helmo:section-size` with the count and document height to its same-origin
  parent, and tracks later disclosure/refresh height changes with a
  `ResizeObserver`. The shell sizes the iframe from that contract and never
  reads ticket markup.
  This page is phone-first: every row must survive 390px, and an
  explicit `.light` or `.dark` class wins over the system preference so the
  shell keeps an embedded page in theme. `npm run smoke` in the estate repo
  drives this page and the other products at 390px in both themes. Run it
  after touching this file's HTML or CSS.
  Every string on the page is store text carrying paths, refs and URLs, so
  `:root { overflow-wrap: anywhere; }` lets any of them break — declared once
  rather than per selector, because three selectors had it and `.situation` did
  not, and one path in a phone-width column dragged the whole document to
  420px. Anything that must stay on one line says
  `white-space: nowrap`, which still wins. `view-responsive.test.ts` asserts
  the rule directly: the estate smoke only sees the defect while some live
  ticket happens to carry a long path.
  `test/view-release-floor.test.ts` is the only test that reads the DOCUMENT
  rather than this file: it spawns the view over a seeded store and checks the
  four release-floor axes against what a browser would receive — every link
  resolves (fragments to ids in the same document, internal links to the one
  route this server has, external ones to absolute http(s)), a measured byte
  and render budget with no subresource at all, no declared width wider than
  the narrowest viewport it can apply at, and an accessibility pass over the
  served markup plus WCAG contrast for the inks Helmo composes on the surfaces
  it draws them on. Findings can reference rows outside the bounded archive.
  `groomStrip` checks which rows the document drew and links omitted rows
  to `?whole=1#H-n`.
  The synthetic fixture in `test/support/served-record.ts` models a
  bounded archive with long bodies, deep evidence lists, and digests.
  The current runner measures JSON responses instead of rendered HTML.
  `test/api-floor.test.ts` is the runner for the surface that replaced the
  view: `API_FLOOR` and `overApiBudget` against the served JSON on stores of
  1,000 and 10,000 closed tickets, built by `seedCapacityRecord` plus
  `seedClosedHistory`. Its load-bearing case is `STORE_GROWTH`, not an
  absolute ceiling — a document that costs more on a bigger store is carrying
  the store, which is the defect that got through. Still unchecked and named
  so: `FLOOR.RENDER_MS` (nothing emits the timing) and the HTML link/markup
  render-timing header requires instrumentation not currently emitted. Use
  realistically weighted fixtures before drawing conclusions from a byte ceiling.
  Nothing in that file opens a browser, so it cannot measure real geometry or
  paint; `packages/shell/scripts/verify-ui.mjs` and `scripts/live-floor.mjs`
  do, the latter against a deployed service. See Commands.
  Budget three minutes for the file and expect no case under a second: one
  read of the 10,000-ticket store costs ~2.5s because every read of the
  archive route is a whole-store query, which is why each case declares
  `600_000` rather than sitting on the repo's 15s floor.
- Evidence refs use one commit per item (`sample@24e8003`), an absolute
  or repository-relative file reference (`sample:docs/result.md`), or a URL.
  Other and draft refs accept free text. Add explanation in `note`. Evidence
  records what was available at the time and is not automatically reverified.
- Evidence `role`: an optional `result` | `supporting` |
  `review` saying what an item is FOR, independent of `kind`. Guarded in
  `store.ts` as well as the zod enum, because the CLI and in-process callers
  never pass the tool boundary and the column is JSON — which may contain older values. No roles are backfilled, and the
  read path must treat an absent role as "purpose not recorded" rather than
  "no result".
- `types.ts` — the shared vocabulary (statuses, blast radii, confidence,
  evidence roles).
- `install.ts` — which installation this process is. All four entry
  points resolve it here rather than each reading `HELMO_DB` on its own, so
  they cannot disagree about the target. `HELMO_HOME` names the installation
  and `HELMO_DB` names its store; either one alone determines the other, so a
  bare `HELMO_DB` (Rev's roster) and a bare default both keep working. Both set
  and disagreeing is refused BEFORE the store is opened, naming both
  candidates — a silent precedence rule is the bug, and an inherited value
  quietly beating an explicit one is the worst case. The installation's NAME is
  not a registry: `REV_LABEL` is the identity rev's supervisor derives from its
  own home and writes into the service environment. All child processes inherit it. `HELMO_LABEL` overrides it
  for a Helmo standing without Rev; failing both it is derived from Helmo's own
  home by the same rule, keyed on the password database rather than on a `$HOME`
  the installation itself could have written. `requireInstallation(env, report, requested)`
  takes the reporter because the CLI's contract is that every failure it prints
  is one JSON object.
  A pinned installation sets `INSTALLATION_RELEASE` to its `ADOPTED.json`.
  Resolution verifies the Rev/Helmo/Roadmap commit set against `RELEASE.json`
  and that this process runs from the selected Helmo directory; a mixed set or
  shared-checkout fallback refuses before the store is opened.
  Every entry point says which
  installation it is about: the CLI puts `installation` IN each result object
  and in each `{error}` refusal (a caller reading the fields it asked for is
  unaffected by one more), the view and remote surface print
  `installationLine()` in their startup line, and the MCP server prints it on
  STDERR because stdout is the protocol channel. `--installation
  <name|home|db>` ASSERTS that target — on any CLI command, and on argv for the
  three surfaces a service definition starts. It cannot redirect: a value
  disagreeing with the environment refuses before the store is opened (opening
  one migrates it), naming both candidates, and `HELMO_HOME`/`HELMO_DB`
  remain the only things that move the target. The check lives inside
  `requireInstallation` so no entry point can resolve a target and forget to
  verify it; a bare `--installation` refuses rather than reading as absent
 .
- `reference.ts` — which installation a RECORD came from, the inbound
  direction of the same question. IDs are minted per installation, so `H-42`
  exists in both and means two unrelated records: a reference an agent copied
  out of A used to resolve against B and answer, confidently, with the wrong
  ticket. Nothing was malformed — the id is the shape ids have, and B really
  does have one. The spelling is `H-17@dev.helmo.b`, split at the FIRST `@` so
  the qualifier takes the same three words `--installation` does (label, home,
  store path) through the shared `namesInstallation()`, and asserts the same
  way: `localRecordRef()` refuses a reference naming another installation
  rather than forwarding it, because forwarding would mean a process bound to
  one store opening a second. A BARE id keeps working everywhere and must — it
  is unambiguous within one installation, which is every single-install user
  and every caller written before this. Applied at the surfaces, before the
  store: every `ticket_id`/`from_id`/`to_id`/`deps[].to` in `tools.ts` through
  `local()`, and every `--ticket`/`--dep` in `cli.ts` through `ticketRef()`.
  Outbound, `tools.ts` puts `installation` (the label alone) on the ENVELOPE
  beside `result`, not inside it — the ids and seat names an agent carries away
  are in `result`, and the line saying whose they are must not read as a field
  of the record. The label alone and not the CLI's full block, because this
  surface lands in an agent's context on every call; `helmo_get_ticket` adds
  `ref`, the qualified spelling, alongside the bare `id`. The DASHBOARD is
  deliberately untouched: `ref()`'s documented promise is that the id and
  nothing else reaches the clipboard, and a bare id is what the human
  with one installation wants to paste.
- `build.ts` — which BUILD this process is running, the other half of
  the same question. A rebuilt artifact may differ from what a process loaded.
  Each process takes ONE snapshot of its own code directory at startup
  (`loaded()`, warmed by every long-lived entry point before it serves) and
  every report compares that against the directory read fresh: `verified`,
  `stale`, `unstamped`, `unverifiable`. The commit named is always the LOADED
  one — on divergence the artifact's sha appears only as the thing nobody is
  executing. What is compared is a digest of the `.js` in the directory, not
  the sha: a dirty tree's commit did not produce the artifact and two rebuilds
  of one commit differ. `.d.ts` and the stamp are excluded because neither
  changes a byte a process executes. A source run under `tsx` has no JavaScript
  to digest and reports `unverifiable`, which is the honest answer rather than
  `stale`. `scripts/stamp-build.mjs` writes `dist/BUILD.json` as npm
  `postbuild`, so `npm run build` stamps with no second step to forget; a dirty
  tree is recorded, not refused, and `--check` fails a stamp older than the
  code beside it. The stamp travels WITH the artifact because a central file
  keyed by repo name cannot describe two installations of one repo,
  and the installation-side tooling prefers it over the deploy record. Rev's
  half that does NOT port is the RUNNING marker: `rev status` is one process
  answering for another, while every Helmo surface answers for itself — so the
  reading lives in module memory for the life of the process, which is exactly
  the life of the bytes it loaded. Reported by `installationLine()` (startup
  line of view, remote and both MCP servers), by `installationRef()` (inside
  every CLI result and refusal), and by the dashboard footer, which re-reads
  per render because a view that stays up across a rebuild is precisely the
  process whose answer changes.
- `schedule.ts` — recurring-ticket schedules: 'every N<m|h|d>' or 5-field
  cron, UTC. A ticket with `schedule` set is a TEMPLATE — standing work, never
  ready itself. Instances spawn lazily on ticket-list reads (the read path is
  the clock; no daemon), linked via parent dep, actor `helmo-scheduler`.
  Instances inherit an explicit template assignee; otherwise the workstream
  seat routes them, and a stream without either leaves them unassigned.
  Skip-if-in-motion is checked and inserted in one immediate transaction.
  After downtime only the latest missed slot
  spawns. An instance in_progress, awaiting_human, or carrying a human answer
  blocks the next slot; a plain open instance nobody started is superseded
  (canceled by the scheduler) when the next slot comes due.

## Commands

- `npm run build` (tsc → dist/), `npm test` (store + e2e against a temp db).
- `npm run floor` runs the release-floor checks alone (links, performance
  budget, declared widths, accessibility) against the served page. They are
  part of `npm test` too, but `npm test` runs them in a second Vitest process
  after the rest of the suite. The view reports its own render CPU time through
  `Server-Timing`; the 600 ms budget therefore measures its work rather than
  time descheduled by unrelated host load. The separate script exists because
  the floor is what a release is gated on and it is worth being able to ask
  for by name.
- `npm run viewport` lays the same document out in Chromium at 360, 390, 480,
  700 and 1280px, delivered and with every row opened, and fails on anything
  that reaches past the right edge — boxes and text runs alike. It is NOT part
  of `npm test`: it needs Playwright's managed headless shell, installed with
  `npm run browser`, and the rest of the suite runs offline.
  Skipping itself when the browser is absent would make a release gate that
  passes hardest when it is doing least, so it fails and says what to install.
  `scripts/browser.mjs` is the shared launcher for viewport checks and
  screenshots. It never falls back to installed Chrome: desktop extension
  policies can close the user's other windows even on a headless launch.
  `test/browser-launch.test.ts` proves the missing-browser path cannot retry
  against a desktop browser and keeps both entrypoints on this launcher.
  Setting `MANAGED_BROWSER_WS_ENDPOINT` connects to a browser the session
  owner already runs instead of launching one: the value must be a loopback
  `ws://127.0.0.1:<port>/<token>` capability, and an invalid endpoint or a
  failed connection raises a sanitized error rather than falling back to a
  local launch. That is for a sandboxed client whose browser lives on its
  owner's host; the owner keeps the host, its policy and its cleanup.
  `npm run screenshot -- <url> <output.png>` replaces direct Chrome commands.
  Two things it taught, both of which made an earlier control useless: every
  row is a collapsed `<details>`, so a browser that only loads the page lays
  out the summaries and never touches the bodies where the long refs are; and
  a browser breaks a long path after its slashes whatever the CSS says, so the
  case that needs `overflow-wrap: anywhere` is a 64-character digest, not a
  path. With digests in the fixture and the rows opened, deleting that one
  declaration takes the document to 624px in a 360px viewport and this is the
  only check in the repo that notices.
- `npm run live-floor -- <origin>` reads the JSON the application polls —
  `LIVE_ROUTES`: Work, its archive page and Overview — off a DEPLOYED service
  (default `http://localhost:4450`, the unified app) and judges each with
  `overLiveFloor` in `src/floor.ts`: `API_FLOOR`'s byte and per-row budgets,
  no ticket store beside Work's rows or in Overview's area cards (issue #32),
  and a warm end-to-end median under `LIVE_FLOOR.READ_MS`. One warming read
  and three timed reads per route, no writes. On the standalone Work view
  (:4420) Overview is not served and is reported as skipped. This is what
  makes the budget appropriate to the record rather than to the fixture — run
  it after a deploy. The time ceiling is wall-clock through the host, so a
  red reading under heavy host load is re-read before it is believed; it is
  set for a read gone quadratic, not for a 2× slip (`LIVE_FLOOR` says what it
  was measured over). `test/live-floor.test.ts` runs the script against stub
  services that carry the store, read slowly, or fail, and each goes red.
- `npm run smoke` drives a create → claim → return → answer lifecycle with
  different truthful fixture actors, asserts every state and event, then
  proves a rejected CLI operation exits nonzero. It always uses a fresh temp
  database and never falls through to the live record.
- `npm run vendor:tokens` / `npm run vendor:avatars` refresh the vendored
  estate design tokens and crew avatar sprite; add `-- --check` to fail on
  drift instead. See below.
- View: `node dist/view.js` (port via `HELMO_VIEW_PORT`, default 4400; binds
  127.0.0.1 — `HELMO_VIEW_HOST` to change). Restart it after rebuilding — the
  running process holds old code.
- Store lives at `~/.helmo/helmo.db` — `HELMO_HOME` or `HELMO_DB` overrides,
  and setting both to disagree is refused (`install.ts`). Agent identity comes
  from `HELMO_ACTOR` env (JSON) for loops; the interactive user-scope env is
  deliberately name+kind only, so interactive writes must pass a truthful
  per-call `actor` override (name, model, harness version) or be rejected.
  The two compose rather than replace (`writingActor` in types.ts, used by both
  the MCP and CLI paths): identity is the caller's to state, but the `session`
  stamp comes from the env, because it says which PROCESS is writing and no
  agent can know its own. An override that stripped it wedged a loop for 24h
  against its own finished claim.

## Invariants that bite

- The event log is append-only; never mutate history. Everything the view and
  agents believe is derived from it.
- `blocks` deps point FROM the waiting ticket TO its prerequisite.
- Done-without-evidence is accepted but flagged — keep it that way; the flag
  is the feature.
- Every ticket says what accounts for it: a `project` tag when it
  belongs to a named project, an `obj:OBJ-n` label when it serves a charter
  objective directly, or one of three `acct:` labels for the third category —
  `acct:direction`, `acct:security`, `acct:estate`. That set is
  closed: an unrecognised `acct:` spelling accounts for nothing, which is the
  point — a category a reader can check beats prose the sweep cannot read. The
  label names the category; the body still names the reason. This is a
  convention, not a schema — nothing is rejected for lacking it; the
  `unaccounted_work` hygiene check simply lists the work nobody can trace back
  to a purpose.
- Workstream budgets are disclosure, never enforcement: nothing in the store
  may block a write because a budget is spent — recording reality always wins.
  The agent-kind rejection in `setWorkstream` is the one hard rule (an agent
  must never steer its own stream).
- Tool-description changes deploy on the next session spawn (loops get them
  immediately; running sessions keep the old text).
- A return carries an issue and a recommendation; options are OPTIONAL, and
  when present there are two or three of them. Requiring them is what
  the store used to do, and it bought a meeting full of manufactured
  alternatives — an asker whose recommendation stood on its own still had to
  name a second course to satisfy the schema. Anything that reads a question
  handles both shapes: `presentation.ts` omits the `options` key entirely rather than
  sending an empty array, and the view draws an "answer this" button in place
  of the option buttons, because on that page the options ARE the answer
  surface and a question without them would otherwise be unanswerable from the
  dashboard. Questions written before the cap can still hold four; readers
  letter what they are given rather than refusing to draw it.
- `returnToHuman` refuses a return whose ask the human has already answered on
  that ticket: `answeredAsks` walks the log pairing each `answered`
  event with the `returned` one before it, and a matching
  `questionFingerprint` throws with the answer quoted, so the caller needs no
  second read to act on it. The check is inside the write transaction for the
  same reason the answer path is: another actor could answer between a read
  and a write. The check includes any previous matching answer on the ticket.
  It cannot wedge a ticket: a situation that accounts for the answer is a
  different fingerprint.
  The same refusal applies to connected work:
  parent/source/related tickets and tickets cited by id in the title, body,
  situation or question, but never through a qualified ref (H-n@other), which
  names another installation's ticket. There the same words still mean the
  same ask, so a sibling session replaying a decision made on its source is
  refused. Only an ask whose every field is identical, case, Unicode and
  whitespace included, matches: the same fields carry resource names, and
  folding them merged distinct objects; a formatting-only repeat
  reaching the human is the accepted cost. Only
  an original human answer counts, never an orchestrator relay; and the match
  must be the latest answer anywhere in the connected set, because a later one
  may have changed or withdrawn it. It reads no meaning from prose. Two
  earlier versions that matched actions, resources and conditions by keyword
  suppressed asks that were not the same; a missed paraphrase
  costs a meeting slot, a swallowed decision costs the human his say.
- Product acceptance is opt-in and exact-ref: no completion is
  `not_requested`; a completion without a current verdict is `pending`; FAIL is
  `failed`; only a current non-author PASS is `accepted`. A caller checking a
  different release manifest gets `pending/stale_verdict`, even if the record
  still contains an accepted older candidate.
- A completion may carry the owner's own `owner_assurance`, for the offer no
  independent reviewer has judged. It reads as a fourth state, `owner_assured`, and
  deliberately never as `accepted`: every reader keyed on `accepted` means
  "somebody other than the author judged this" and still refuses, so a gate
  that honours an assurance says so in its own code. Any verdict against the
  completion takes the decision back off the owner — a qualifying PASS is
  `accepted/independently_accepted`, a FAIL is `failed`, a non-qualifying one
  keeps its own `pending` reason. It rides on the completion event, so it
  cannot drift from the refs it assures, and it is refused whole if any of its
  `checks` or `direction` fields are missing. The store cannot establish that
  the checks were run; it makes the claim explicit and attributed, and the
  enforceable half stays in the publication gate that re-runs the scanners.
- A completion carries a verdict set. Within one completion a
  reviewer's latest verdict is theirs and replaces their own earlier one;
  aggregation then runs across reviewers, and the strictest governs. A FAIL is
  cleared only by a new completion — no later PASS on the same refs can clear
  it, which is exactly the overwrite this replaced. Disagreement reports as the
  distinct reason `contested`, and `verdicts[]` carries the whole set; the
  singular `verdict` still names the one that governs, so readers written
  before the set keep working.
- `listTickets` sorts terminal statuses last, then priority, then age — agents
  are told to open every iteration with `{assignee: <name>}`, and a first page
  of closed tickets reads as an empty queue. The view
  buckets by status, so it is indifferent to the key; anything new that pages
  results is not.
- Every write transaction runs `.immediate()`, and that is load-bearing. These
  transactions read before they write (minting an id, loading a ticket), so a
  deferred begin asks for the write lock partway through — an upgrade SQLite
  refuses with an instant SQLITE_BUSY instead of waiting, so `busy_timeout`
  never applies. Drop an `.immediate()` and concurrent writers start throwing
  again under contention, with every non-contending test still green.
  The tests guarding this spawn a real second process to hold the lock, and
  they wait for that process to print `HELD` rather than sleeping a fixed span.
  A sleep is a race the harness loses under load — the write then meets no lock,
  finishes in a millisecond, and the suite reports the store broken when nothing
  was tested at all. Any new contention test wants the same handshake.

## The roadmap seam

The Roadmap integration uses four public Work API features:

- an optional `project` tag on tickets (create/update; '' clears), another
  grouping string alongside workstream and the join key for cost rollups;
- a `project` filter on the ticket query;
- an exact `project_actual` on project-filtered ticket queries: ticket count
  and stored cost total for the whole project, independent of pagination, so
  a rollup never needs one full-record read per ticket;
- The standing queue notice is retired. Its table and replay path remain
  for older event logs. There is no writer or response field.
- The workstream `goal` is retired. The invariant now:
  **steering fields carry numbers and names only** (`budget_usd`, `seat`).
  What done means for a stream lives in the seat's profile or the project
  body — capped, reviewed, owned files — never in a field. `setWorkstream`
  refuses a `goal` key outright; `test/tools-surface.test.ts` pins the
  `workstreams` row and `workstream_steering` shapes to an allowlist so a new
  string field fails the suite; the dashboard's "Workstream steering" section
  is gone. The `goal` column and historical `workstream_set` payloads remain
  for exact replay; nothing reads them.

## Legacy visual sources

Helmo owns the legacy CSS and avatar source in `packages/core/assets/legacy`.
The embedded modules remain byte-identical in rendered content; a release
carries everything needed to render them. `npm run vendor:tokens` and
`npm run vendor:avatars` regenerate from those included sources. Drift tests
always run, including in a cold clone with no sibling checkout. Missing
sources fail instead of skipping. Explicit `ESTATE_TOKENS_CSS` and
`ESTATE_AVATARS_SVG` overrides remain development-only options.

`UI.md` governs the current application preset. The legacy Work view keeps
its aliases at the top of `CSS` in `view.ts`. It uses the vendored theme for
surfaces, ink, borders, radii, status colors and links. Status color always
accompanies a text label. The text aliases are distinct from chart colors
so they remain readable.

The Work view uses `--ink-3` for muted text, `--link` for links and
`--hairline` for borders. The token test checks for literal colors,
self-referential aliases and dark-mode surface coverage.

## The crew avatars

`src/estate-avatars.generated.ts` is a second vendored copy, on the same seam
and for the same reason: core's `assets/legacy/crew-avatars.svg`, refreshed by
`scripts/vendor-estate-avatars.mjs`, checked by `test/estate-avatars.test.ts`.
The sprite is inlined into the page body and referenced with
`<use href="#crew-mason-agent">`. No colours come with it — a mark is
`currentColor` over `var(--crew-<name>)`, which the vendored **token** file
already defines, so the two copies interlock and neither carries a value the
other owns.

What the module adds beyond the copy is an *index*: `AVATAR_MARKS` and
`AVATAR_KINDS` are parsed back out of the composed symbols the sprite actually
carries, never hand-listed. That matters because everything in this area fails
silently — a `<use>` at a symbol that is not there draws nothing, with no
console error, no failed request and a 200 on the page. The vendor script
refuses a sprite with no composed symbols and a sprite that is missing any
mark at any kind, for the same reason.

**Shape says kind, colour says who, and the name is always there.** The frame
comes from `actor.kind` — a rounded square for an agent or orchestrator, a
circle only for a human. Kind is *read*, never inferred from a name:
`Store.actorKinds()` answers with the kind each name last wrote under, and the
timeline passes the kind its own event recorded, which is better still. A name
Helmo has never seen write gets no mark and renders as bare text; `person` is
the fallback mark for a human with no role mark, which is why `operator` has one
and `helmo-scheduler` does not.

Color helps readers find a mark but does not identify its owner. `actor()`
always renders the name beside the mark, and `.actor { white-space: nowrap }`
keeps them together. The avatar test checks that the mark is not rendered alone.

The in-motion holder, timeline actor and completed agent chain show marks.
Ordinary rows show the assignee as plain text.

## Copying a reference

the operator carries records into agent conversations by their id, so every visible
id on the page has a copy control beside it. One renderer draws them all —
`ref(id, href?)` in `view.ts` — and that is the whole mechanism: there is no
second way to draw a `.tid`, which is what makes "any reference on screen can
be copied" a property of the code. `test/view-accessibility.test.ts` holds it
there by asserting no renderer builds one by hand.

What goes on the clipboard comes off `data-copy`, never off the rendered text,
so a badge, an ellipsis or a future prefix drawn beside an id cannot reach the
paste. The control is 18px of glyph with a transparent `::after` overlay taking
it to a 44px target; a finger-sized icon beside 12px monospace would dominate
every row. Two things that look optional are not: `e.preventDefault()`, because
most of these sit inside a `<summary>` and engines differ on whether a button
inside one still toggles the disclosure; and the `document.execCommand`
fallback, because `navigator.clipboard` is secure-context only and this page is
plain http — a phone reading the estate over the LAN takes that path every
time, and a copy button that silently does nothing there is invisible from a
localhost browser.

`test/view-viewport-render.test.ts` proves it end to end in Chromium with a
real clipboard, including the no-API path, so `npm run viewport` is where this
is actually demonstrated. The roadmap ships the same control, spelled the same
way (`helmo-roadmap/src/view.ts`); it has no browser in its toolchain, so it
asserts the shape and leans on this repo for the behaviour.

## Opening a result

A closed row separates three things that used to read as one evidence tail:
what the work produced, evidence about it, and `productAcceptance()`'s release
state.

**Do not infer purpose from the reference kind.** A commit, file or URL can
be the result or support it. Guessing from its spelling can hide a delivered
result or show multiple links without explaining which one to open.

Purpose is recorded now. `Evidence.role` is `result`, `supporting` or
`review`, independent of `kind`; `resultDisplay()` in `src/presentation.ts`
reads it and `view.ts` serves it as `display.result` on every row; the shell's
`Results()` draws that instead of filtering on `kind`. Tests are in
`test/view-result-role.test.ts` (the projection and the served document) and in
`packages/shell/test/work-result.test.mjs` (what a reader sees).

Four things about the read path are load-bearing, and each was a defect
somewhere before it was a rule:

- **`kind` and `role` are open strings, not unions.** `evidence` is a JSON
  column that can contain values outside the tool schema. An unreadable `role` is treated
  the same way: it is listed, never promoted.
- **Nothing is back-filled.** An
  item with no `role` gets a frozen, labelled fallback — the same
  `kind === "url"` guess, marked *purpose not recorded* — and that is the only
  thing it is ever used for. It is never applied to an item that carries a
  role, never to a ref another item has stated a role for, and never extended.
  A recorded result also outranks an inferred one for the action, so appending
  the pushed-to-GitHub URL after a roled commit does not hand the button to the
  guess.
- **The projection carries places, not copies.** `display.result` holds indices
  into the row's own `evidence` array. This avoids duplicating payloads the
  client already has and keeps the response within the byte budget.
- **Reachability decorates the result; it never reassigns it.** Whether a ref
  opens is a property of the device doing the looking, so the projection is the
  same answer for every reader and the shell's `target()` decides. A localhost
  URL is about the machine serving Helmo, not the phone reading it: read
  remotely it stays the result, says *Not reachable from this device*, and
  renders its ref copyable. Read from localhost the same record is a link. That
  is why the reader-facing proof server-renders rather than driving a browser —
  `verify-ui.mjs` always looks from loopback, where case 6(b) cannot happen.

## What got done, in the past 24 hours

A done status says the ticket ended, not what it produced. Completing ordinary
work records an authored result, which the Overview card reads back.

`completion_account` on a ticket is `{category, summary, author, recorded_at}`.
The caller supplies only the first two; Helmo stamps the author from the
writing actor and `recorded_at` from the event's own instant, and **refuses** a
caller that states either — accepting-and-overwriting would mean an agent
believing it signed an account it did not. The ten categories are in
`COMPLETION_CATEGORIES` (`src/types.ts`) and the summary is 1–280 Unicode code
points, counted in code points so an account written outside the BMP is the
length its author sees.

**Ticket `type` is not rewritten and is never read as a category.** `build` has
no mapping on purpose: whether a build was a Feature, an Improvement or a Bug
fix is a judgment only its author holds, and guessing one would put words in
their mouth on thousands of closed records at once. Exactly five legacy types
supply a compatibility category (`research`, `planning`, `writing`, `ops`,
`review`); every other value reads as Uncategorised, and the card says *from
its type* wherever the map rather than an author chose it.

Three doors, and the gate is at the store rather than the tool boundary because
the CLI and in-process callers never pass that boundary:

- **Closing ordinary work requires an account**, unless the ticket already
  carries one (so an author may record the sentence on live work and close in a
  second call). Cancelling requires none — abandoned work produced nothing.
- **A human's own answer resolving a ticket as done stays valid without one**,
  and is displayed as missing. Requiring one there would mean an agent writing
  a sentence in the operator's name about work he resolved himself. It is also the
  only remaining way to produce an account-less `done` record, which is why
  `verify-ui.mjs` seeds one to exercise missing accounts in the current view.
- **A correction is accepted on a terminal ticket**, alongside note and
  evidence. It replaces the materialized account and the event log retains
  both readings; everything else about a closed ticket still refuses.

`recentResults()` in `src/presentation.ts` is the reading. The window is
half-open at the bottom and closed at the top — `as_of - 24h < closed_at <=
as_of` — selected on a ticket's CURRENT state, so a reopened ticket is absent
while it is open and returns at its later close, and a verdict or a late
evidence append changes a row's decorations without moving a record into the
window. `closed_at` is compared as an instant, not a string: the column is text
and an imported record can spell the same moment differently.

**The server fixes the window, not the browser.** `as_of` travels with the
rows, so two readers on two machines agree what the past 24 hours held, and a
document held over from a failed refresh labels the window it actually
describes instead of being redrawn against a local clock. The card draws six
rows and links the remainder; the document carries `total`, so unknown coverage
is never rendered as zero.

There is no accomplishment total and no cross-ticket grouping. A build, its
technical review and its security review are three truthful records with
distinct categories, not three claims that the feature shipped three times —
and dependency edges, shared projects and matching refs do not state an
outcome identity strongly enough to merge them. A roll-up needs an explicit
durable outcome id, and this widget must not invent one.

`seatWork()` beside it answers a different question for Overview's condensed
roster: what each agent is holding RIGHT NOW, keyed by assignee.
Only `in_progress` with a name on it counts. Reserved work is work handed to a
seat and open work in its workstream is work it might take next; reading either
as current work is how a glance view starts saying an idle agent is busy. The
map is prototype-free, so a seat named for an inherited property cannot answer
for one that holds nothing. The runtime joins it to its own session
states — it cannot read this store, so `serve.js` passes this map in.
Proof: `test/seat-work.test.ts`, driven through the store's real claim
transition rather than hand-set fields.

See `test/recent-results.test.ts` (window, rows, and the account through the
store, MCP and CLI paths) and `packages/shell/test/recent-results.test.mjs`
(what a reader sees). Both themes and the accessibility audit come from
`verify-ui.mjs`, which already walks Overview at three widths.

## Tokens, completions and requests over time

`activityEvents()` in `src/store.ts` reads the record; `teamActivity()` in
`src/presentation.ts` buckets it; `activitySnapshot()` in `src/view.ts` fixes
the instant and the zone, and `packages/cli/bin/serve.js` joins it onto
Overview.

**Three sources, and two of them have a path a partial reading would miss.**

| Series | Read from | Watch for |
| --- | --- | --- |
| Tokens reported | `$.tokens` on **every** event type | an agent's own figure rides on its `updated` event; a harness's metered figure arrives later as `spend`. Reading one event type shows a fraction of the week. Deltas are signed: a meter nets out the self-report |
| Tickets completed | the ticket's current `closed_at` | read off the ticket exactly as `recentResults` reads it, so the chart and the results card cannot disagree |
| New requests for you | `returned` events, `needs_human` in a `created` payload or an `updated` diff, **and** `release_handoff_recorded` | the release handoff sets the marker in its own transaction and writes no diff for it, so the three obvious paths undercount every release sitting |

Counted when REPORTED, never when the work ran: nothing in the record says
when that was, so a session-total report lands once, at its report instant, and
a correction nets out where the correction landed. The widget says so in the
same words `usageDisclosure` uses.

`done` is terminal here, so a counted completion bucket is stable: no agent can
reopen or re-close its own work, and the contract's reopen rule covers a record
arriving by replay or import. Deduplication is structural — one row per ticket.

**Buckets are cut on the server's local clock**, because a day is what a clock
says and not 86,400,000 ms counted backwards. Both instants, a `length_ms` and
the server's own label travel with every bucket, and the zone is named in the
document: a browser must no more relabel these than it may re-window `as_of`.
The newest bucket of each range is partial, which is why the Day range reaches
back up to 25 hours rather than exactly 24.

The local-clock arithmetic is the part to read carefully if you touch this. A
wall-clock time names two instants the night a clock falls back and none the
morning it springs forward, so `instantsOf` returns a list and keeps only
candidates that read back as the time asked for. `alignedStart` takes the LAST
candidate at or before the instant it was given — taking the first merged the
repeated hour into one two-hour bucket, and a single-pass inversion made the
backward walk stall on the transition and repeat a boundary. Each older
boundary is then the aligned start of the millisecond BEFORE the newer one,
which cannot drift even in a zone whose offset moves by half an hour. The
invariant worth keeping is that the buckets partition
`[window_started_at, as_of]` exactly: `test/team-activity.test.ts` asserts it
through a 25-hour London day and a 23-hour New York one.

Overview takes this reading every fifteen seconds, so it is indexed rather
than scanned with `idx_events_ts`. The index limits the scan to the requested
window, whose matching payloads still need to be parsed.

Unknown is not zero: a bucket that ends at or before this store's first event
and holds nothing carries `before_record` and is drawn as a gap. It is marked
after the counting, not before, because on an installation minutes old `as_of`
and the first event are the same instant — which flagged a bucket with real
counts in it.

Proof: `test/team-activity.test.ts` (buckets, zones, both daylight-saving
cases, the counting rules, and the sources through the real write paths),
`packages/shell/test/team-activity.test.mjs` (what a reader sees, and the
numbers table). The BARS are proved only in `verify-ui.mjs`: the chart
container measures itself, so a server-rendered proof sees an empty div. That
run also seeds a record spread over time — the product's own events, moved in
time on a second connection, because nothing here can write a backdated event.
The coverage band appears only when the seeded record starts inside the week.
Generate all fixture timestamps relative to `now` and check the oldest one.

## Reading a title

Give long titles scan-friendly presentation without adding a stored summary.

`title(text, cls)` splits there and draws the lead at the title's weight with
the remainder in `.tdetail`. It is presentation and nothing else: no stored
field, no title rewritten, and **what renders is byte-identical to what is
stored** — the separator is kept, nothing clipped or elided — so selection,
find-in-page and a screen reader still get the whole title. That invariant, not
the split, is what `test/view-title.test.ts` holds, against the real rendered
page.

The lead is capped at 48 characters so a split only ever promotes a short
handle rather than the first half of a sentence, and the remainder must reach
12 characters to be worth quieting. The separators are a colon or an en or
em dash. A spaced hyphen is not a separator.

Both spans are inert and sit inside the row's existing `.rtoggle` button, so
this adds nothing interactive and cannot bring back `nested-interactive`. `helmo-roadmap/src/view.ts` carries the same rule for project titles
and proves it the same way.

## A ticket's history is a bounded page

The append-only event log can outgrow a host tool-response limit. Page it
without dropping events.

`store.getEventPage(id, {cursor, limit})` is the one reader all four served
surfaces go through — `helmo_get_ticket` (`format: "history"`), `helmo work
get --history`, `GET /api/v1/work/tickets/H-n`, and the dashboard's own
history section. One reader on purpose: three independent answers to "what is
this ticket's history" is how one of them ends up wrong, and the human view
being tied to the agent-facing contract is the point, not a convenience.

`store.getEvents(id)` is deliberately untouched — whole, oldest first. Nothing
internal needs to page, hundreds of assertions read `.at(-1)` as the newest
event, and the bound belongs on the way out, where a response has a size.

Three properties, each measured rather than asserted:

- **Newest first.** Oldest-first is the defect that made truncation worst: a
  reader that loses the tail loses the obligations recorded since, and keeps
  the opening it does not need.
- **Bounded in bytes, not just in count.** `EVENT_PAGE` 20 and
  `EVENT_PAGE_BYTES` 24,000. A count cannot bound the response because event sizes vary.
- **Nothing silently lost.** A value that does not fit is replaced in place by
  `{elided: true, path, bytes, sha256, head, read, items?}` and listed in
  `history_reading.elided`. Keys are never touched, so which fields an
  `updated` event changed stays as legible as it was. `read` is the exact
  command that prints the value whole, on stdout where no response budget
  applies, and `sha256` lets the caller prove it got that value.

`boundEvent` runs two passes. The first is the per-string cap
(`EVENT_VALUE_BYTES`, 10,000 bytes). If the event is still too large,
the second pass elides small subtrees first and preserves unrelated sibling
fields. A list of individually short evidence items can exceed the event
budget even when no single string needs elision.

`history_reading.bytes` counts the entire serialized page. `over_budget`
marks an event that remains too large after all eligible elisions. The
first event is always admitted so pagination can advance.

Proof, and what it does not cover:

- `test/history-page.test.ts` — the contract: order, the walk, the budget,
  elision, retrieval, concurrent growth.
- `test/history-surfaces.test.ts` checks that the four surfaces agree and that
  state and history together fit the response ceiling.

Compatibility for callers outside this repo is the table in
[COMPATIBILITY.md](../../COMPATIBILITY.md).

## A ticket's state is bounded, and `brief` is where the authority is

Individual ticket fields can also exceed the response budget.

`store.getTicketState(id, extras, {body_cursor, body_limit})` is the one
reader all four surfaces go through, for the reason `getEventPage` is:
the ticket asked that the human view and the agent-facing output consume the
same current contract. `extras` is whatever the calling surface assembles
beside the ticket, bounded under the same budget — a reader's response is the
whole of what arrives, not the ticket's share of it. `store.getTicket(id)`
stays whole and unbounded, as the store's own answer to its own questions.

**A body is PAGED; everything else is ELIDED.** The difference is deliberate.
A body is one authored document read in order, so a page plus a cursor loses
nothing — walk `next_cursor` and you have all of it, byte for byte. A 37 KB
evidence array or an 8 KB acceptance note is a field a reader wants whole or
not at all, so it is withheld as the same `{elided: true, path, bytes, sha256,
head, read}` marker the history page uses. `boundPayload` is that one rule,
shared: `boundEvent` is now a thin wrapper that adds the event's own frame to
the measurement and its own retrieval route.

**The presentation layer does not decide which part of a long body is current.**
The first page is a commission that may be a year stale; the last is a progress note with none of
the obligations it was written under. Picking either makes an excerpt into
authority by accident, which this ticket explicitly forbids. So there is a
`brief`: an AUTHORED current record — objective, live obligations and
decisions, acceptance, state, blockers — capped on write (`BRIEF_BYTES`
8,000, a third of `STATE_BYTES`) so it is always served whole and never
bounded. A reader that gets a brief got all of it.

- **Nothing is derived or back-filled.** A ticket without one reads `brief:
  null`, `authority: "body"`, `brief: "unrecorded"`. Reading a ticket never
  gives it a brief.
- **A ticket without one is not silently truncated either.**
  `state_reading.complete` is false and the cursor to the rest is in the
  response, so a reader is told it does not hold the whole authority and
  exactly how to get it.
- **It replaces rather than appends**, and the version it replaced is in that
  update's own event diff, so a discharged obligation stays auditable.
- **`brief_reconciled`** is false once the ticket has been written to since
  the brief was recorded. Trusting a stale brief is the one failure an
  authored current record introduces, so the reading states it rather than
  leaving a reader to compare `recorded_at` against `updated_at`.
- A brief over any ceiling is **refused with the overage**, never stored
  truncated, and is refused on a terminal ticket: a closed ticket has no live
  obligations.

Response budgets are defined in the projection. A body page is capped at 12,000 bytes. `STATE_VALUE_BYTES` 10,000 for an individual state value. `STATE_BYTES` 20,000 for a state-only read.
`RESPONSE_BYTES` 40,000 for the budgeted parts of a response carrying both
halves, divided between them by `eventBudget`.

### Measure the served response

State, history, reading metadata and the response envelope all consume the
same budget. Keep the metadata index compact. The digest, opening and read
command remain at the withheld field rather than being duplicated in the index.

`getTicketReading` measures the log and its reading metadata and trims
to the caller's ceiling. The MCP envelope uses `JSON.stringify(body, null, 1)`,
so indentation can make a response larger than the compact store reading.
`helmo_get_ticket` now measures its own serialized envelope and lowers the
store's ceiling by the inflation it finds. The CLI and the dashboard route pass
no ceiling: neither has a host size limit, and stdout and a browser fetch are
not tool responses.

The lesson generalises, and `test/state-surfaces.test.ts` holds all three
cases: **a budget that leaves out the reading is not a budget, and a budget
measured anywhere but on the artifact that arrives is a number nobody can
check.**

Cursors are **byte offsets**, with two adjustments that keep that honest: a
cut never lands inside a UTF-8 character, and a page ends at a line break
where one sits near the end of the window. Both move the offset that is
REPORTED, so a walk visits every byte exactly once whatever they do. A limit
smaller than one character overruns by that character rather than returning an
empty page: a walk that cannot advance is the worse failure.

Proof:

- `test/state-surfaces.test.ts` — 29 cases: the budget, the lossless walk,
  multi-byte boundaries, line breaks, the tail cursor, where the authority is,
  every brief ceiling, the replaced-brief audit trail, elision and retrieval,
  and the four surfaces agreeing.
- `state_reading.bytes` IS what the state serializes to, asserted against
  `JSON.stringify`.

**Not covered, stated plainly.** The `/api/v1/work` list snapshot is a
different document with its own bounding (`recordTickets`, `ARCHIVE_PAGE`) and
still spreads whole bodies into its rows, a query-scaling concern, not
this contract, and the dashboard's row view reads it. And `deps` on the detail
route stays outside the state budget: one ticket's links are a handful of rows
and duplicating them inside the state to budget them would cost more bytes
than it saved.

## A loop is not offered what it will only be refused

`buildServer` registers every tool, then removes two of them when the server's
bound identity carries a `rev:` session stamp: `helmo_answer_ticket` and
`helmo_set_workstream`. Both refuse that stamp in the store, so what a loop
sees offered is now what a loop can actually use.

- `revLoopIteration` checks the server-bound session stamp rather than the
  caller-stated actor kind. Tool registration and the store use that same
  predicate, so a loop is not offered tools it cannot use.
- **What is NOT trimmed, and why.** Only tools the store refuses outright.
  The runtime still exposes ticket filing and human questions.
- **Who is untouched.** Attended sessions, and remote callers — `remote.ts`
  builds with `null`, and `revLoopIteration` reads a missing identity as not a
  loop. The CLI is untouched too: a loop reaching either command there gets the
  store's refusal, which is the point of enforcing in the store as well.

Cases: `test/loop-capabilities.test.ts`. The catalog case asserts the withheld
set is EXACTLY those two, so a change that took a third tool with it reds.

## Scoped meeting marks

Work records meeting starts, closes and expirations as append-only events.
An attended seat marks exact project IDs, ticket IDs, or a `topic:<slug>`
label. Marks apply only to that seat's unattended work. Direct writes and
atomic claims use the same scope as the filtered ready query. Starting a mark
does not take an existing claim away from the loop. Close requires a handoff
and makes it available to the next matching launch and ticket read. The idle
poll records expiration once and treats release as a readiness edge even if
nothing else on the ticket changed.

Roadmap guards its own writes through the Work callback in unified MCP, or
through Work CLI when a standalone MCP server is explicitly paired. Neither
Runtime nor Roadmap opens the Work database directly for this feature.

## Neighbors

Rev (formerly Capstan), a sibling project, supervises the bash loops that draw
work from this record; it consumes the helmo-cli contract and injects the MCP
server into agent sessions. A separate shell can frame this
view whole and embeds its Awaiting-you section; Helmo remains the sole renderer
and record owner. Estate also owns the design tokens and avatar sprite this repo
vendors. Operators keep their own agent identities and estate maps outside this
repo. helmo-roadmap is a client of this repo's MCP surface and holds no code
path into it; the seam above is the whole coupling.

## Ended execution claim repair

`ended-claim-reconcile --ticket <id> --record <JSON>` is the Runtime-only
STOP-obstacle release boundary. Runtime observes the stopped worker and completed
launch; Work does no process inspection. Work requires Runtime provenance,
a fresh consistent proof, the exact unchanged session/generation plus ticket
event sequence and timestamp, a unique body correction and a concrete STOP
obstacle (reason, resume_when, optional owner). Its IMMEDIATE transaction appends the correction, sets OPEN
without changing the reservation, installs the obstacle and retires the generation.
Workflow-bound claims, existing obstacles and historical holds refuse. Normal foreign-attempt write
checks remain in force. Provenance is asserted, as for existing CLI writes;
this is not protection from a malicious local process forging Runtime's actor
or proof. The Runtime command is the supported operator entry point.
