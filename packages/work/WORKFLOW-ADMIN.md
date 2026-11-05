# Workflow administration (GP H-2521, R-70)

The workflow tables (H-429 to H-433) had no supported writer: definitions,
runs, attempts, manifests, requirements, outcomes and retries were `Store`
methods only tests called. Issue #18's acknowledgement promised that the
remaining workflow-object commands would use the existing trusted-actor
boundary, and that definition installation and alteration would get "an
explicit authority rule and security review before that surface ships". This
document is that rule and that review. It governs `workflow-*` in
`helmo-cli`.

## Who may administer

An **installation administrator** is the actor the process environment binds
in `HELMO_ACTOR` when that actor:

- has kind `human` or `orchestrator`, and
- carries no `session` or `generation`, so it is not a supervised worker or a
  loop iteration, and
- is not running inside a Rev session (`REV_LOOP` unset).

This is the existing boundary, not a new grant:

- **Environment-bound, as decisions are.** `recordWorkflowDecision` accepts
  no caller-supplied identity. Administration likewise refuses `--actor`.
  The writer is whoever the process environment says it is.
- **Human or orchestrator, as workstream steering is.** `setWorkstream`
  already rejects agent-kind actors and Rev loop iterations.

Every Rev worker and every summoned or desk role is an `agent`, so ordinary
workers gain no administration authority. Reads (`workflow-show`) need no
actor.

There is no MCP administration tool. A loop's MCP server is bound to an agent
actor and could never use one. Omitting the tool keeps administration off
every model's tool list.

## What a revision means

- `(workflow_id, revision)` is immutable. Installing the identical definition
  again is a replay; a different definition under the same revision refuses.
- **Versioning is installing a new revision with `--after <current>`.**
  - The current revision is the most recently installed one.
  - The first install of a workflow takes no `--after`.
  - Every later one must name the current revision exactly.
  - Two administrators racing to version the same workflow cannot both
    succeed: the loser is stale and refuses.
- **A run is pinned to the exact revision named when it starts.** There is no
  implicit "latest". Its attempts, retries, requirements and admissions all
  read that revision. Installing a newer revision never reinterprets an
  active attempt; moving work to a new revision means starting a new run.
- Revisions are never deleted or edited. Retiring one is not part of this
  slice: an old revision simply stops getting new runs.

## Operations and their idempotency

Every mutation names its own subject id, runs in one IMMEDIATE transaction,
and records one row in `workflow_admin_actions` with these fields:

- `key`: the operation and its subject
- the actor
- the exact request
- the result

The rules for replays and refusals:

- **Replay.** Repeating a request with an identical key and request returns
  the stored result with `replayed: true` and writes nothing.
- **Conflict.** The same key with a different request refuses with
  `workflow_admin_conflict`.
- **Refusal.** An unauthorized, stale or invalid request refuses before
  anything is written: no half-installed definition, no orphan history row.

| command | key | effect |
|---|---|---|
| `workflow-install --file F [--after R]` | `install:W@R` | Validates the definition with the existing closed schema, then installs it. |
| `workflow-run-start --run ID --workflow W --revision R` | `run:ID` | Creates a run pinned to `W@R`. |
| `workflow-attempt-create --attempt ID --run RUN --stage S` | `attempt:ID` | Creates the first attempt (ordinal 1) of a stage. Every later attempt comes only from retry. |
| `workflow-manifest-add --file F` | `manifest:ID` | Adds an immutable manifest. |
| `workflow-requirement-add --file F` | `requirement:ID` | Adds a requirement on the run's revision. |
| `workflow-outcome --attempt ID --outcome O` | `outcome:ID` | Records the outcome. `advanced` is exit-gated. Outcomes are mutually exclusive. |
| `workflow-retry --attempt NEW --from OLD --diagnosis M --change M` | `attempt:NEW` | Creates the evidence-bound successor of a rejected or cancelled attempt, pinned to the same revision. |
| `workflow-cancel --attempt ID --reason T` | `cancel-attempt:ID` | Cancels one attempt that has no outcome yet. |
| `workflow-cancel --run ID --reason T` | `cancel-run:ID` | Cancels the run and every attempt in it that has no outcome yet. |
| `workflow-show --run ID` / `--workflow W` | (read) | Shows state, attempts, outcomes, invalidations, retries, bound tickets and administration history. |

Retries and first attempts share the `attempt:` namespace, so one id cannot
name both.

## Cancellation and recovery

Cancelling an attempt is built from existing primitives, so an older build
reads it safely:

1. It records an invalidation with reason `cancelled:<reason>` and source
   `admin:<key>`.
2. It records the terminal outcome `aborted_quarantined`, which leaves the
   attempt in state `complete`.

The consequences:

- **Execution stops.** `launch-revalidate` fails on the invalidation. A
  worker holding the bound ticket loses it at its next resume: the claim ends
  and the ticket goes open with `needs_human`, the existing H-687 path.
- **The ticket can still close.** The attempt is `complete` rather than
  `quarantined`, so the bound ticket is not stuck.
- **No new admission.** This build refuses to admit a rejected or cancelled
  attempt (`stale: ["outcome"]`) and any attempt in a cancelled run
  (`stale: ["run"]`). That closes the earlier gap where reclaiming a failed
  attempt's ticket set the attempt back to `running`. An `advanced` attempt
  keeps its existing behavior: an ordinary handoff round trip on its ticket
  re-admits it, and an existing store test depends on that. Nothing here
  changes it.
- **Recovery is a retry.** A cancelled attempt in a live run is retryable
  like a rejected one. The successor carries diagnosis and change evidence,
  stays on the same revision, and must pass fresh admission.
- **A cancelled run is final.** It takes no new attempt and no retry.

Restarting the process loses nothing, because every state is in SQLite. A
replayed command after a crash returns its stored result, and a half-applied
command cannot exist.

## Security review

This review was conducted with the change, on November 5, 2026, by Builder
(Harness lane) under GP H-2521. It examines the installed surface; it is not a
standing gate.

1. **The threat this boundary stops.** It stops a cooperating agent that
   reaches for administration by mistake, or because its prompt told it to.
   Such an agent cannot get there through Helmo's surfaces:
   - No MCP tool exists.
   - The CLI refuses inside a Rev session.
   - The CLI refuses agent-kind or session-stamped identities.
   - The CLI refuses a caller-supplied `--actor`.
2. **What it cannot stop.** `SECURITY.md` already states that the account's
   permissions are the effective boundary. A loop session can scrub its
   environment, forge `HELMO_ACTOR`, or open the SQLite file directly.
   Identity here is provenance, as it is everywhere else in Work. A hostile
   process running as the operator's account is out of scope, as before. This
   surface widens nothing an account holder could not already do with
   `sqlite3`.
3. **Definition content is inert.**
   - A definition is stages, `after` edges and scope names, validated by the
     existing closed schema (unknown fields, cycles, duplicate stages and
     unknown prerequisites refuse).
   - It names no commands, paths, recipients or actors.
   - Authority over decisions stays in requirements: exact actor name and
     kind, with independence from manifest creators.
   - A malicious definition can at worst gate work that its own runs bind to.
   - Ordinary tickets are untouched, because only a ticket created with
     `workflow_attempt_id` is gated.
4. **Alteration is append-only.**
   - Revisions are immutable, and versioning is a compare-and-set on the
     current revision.
   - Active attempts are pinned, so no installed change can silently
     reinterpret admitted work or its evidence.
   - Requirements bind one revision and one subject manifest. A requirement
     added later cannot open an already-admitted attempt; it can only make
     the next admission stricter.
5. **Duplicate execution.**
   - Replays write nothing.
   - Rejected and cancelled attempts cannot be admitted again.
   - A retry needs a terminal predecessor and a free next ordinal (the
     existing `UNIQUE(run, stage, ordinal)`), so two retries of one
     predecessor cannot both exist.
6. **History.** `workflow_admin_actions` is insert-only and records who did
   what, with the exact request. Existing invalidation, outcome and retry
   rows keep their meaning.
7. **Residuals.**
   - There is no revision retirement and no MCP surface; both are deliberate.
   - Administrator identity is only as strong as the account boundary.
   - Neither is a regression.

Verdict: the surface may ship under this rule. No new role, gate or standing
review follows from it.

## Rollback

- The migration is additive: one new table (`workflow_admin_actions`). No
  column changes and no rewritten rows.
- To roll back, adopt the previous Helmo build through the installation's
  ordinary upgrade path. The older build ignores the new table, and
  cancellations read correctly there as invalidated, `aborted_quarantined`
  attempts.
- One thing is lost on rollback: the older build has the gap described above
  and does not refuse admission of a rejected or cancelled attempt.
