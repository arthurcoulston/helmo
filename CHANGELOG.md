# Changelog

Helmo is one product with one version number; what that number promises is in
[VERSIONING.md](VERSIONING.md). `0.6.0` is the first consolidated version, and
the notes below it are the three products' own published notes under their own
numbering, carried over unchanged under the area each belonged to.

Work's section is the text published as `helmo` **v0.5.0**, taken from the
`helmo/v0.5.0` tag. The release was cut on its own branch, so the main line the
consolidation imported still carried that release's notes under "Unreleased";
this is the published wording, which is two entries and one commit reference
longer.

## v5.0.0 — 2026-12-02

A major release with one change. A Helmo entry point now opens only a store it
was aimed at. Store schemas, MCP tools, CLI commands and
`packages/runtime/MIGRATION.json` are the same as v4.0.3's. Before adopting,
read [INSTALLATIONS.md](INSTALLATIONS.md#upgrading-from-v4-to-v500): any
launcher that relied on the default home must now name it.

### Changed

- **An entry point that names no installation refuses.** This applies to the
  Work and Roadmap CLIs, MCP servers, views, the app, the remote surface and
  Roadmap's migration. With neither a home, a store nor a `HELMO_BINDING` set,
  they now stop before opening anything. The message names the default store
  they would have opened and the variable that selects it. Before this change,
  such a process opened `~/.helmo/helmo.db` or `~/.helmo-roadmap/roadmap.db`
  and migrated it on open. On Nov 9, `helmo-cli --help` run from an agent
  shell without a home migrated another installation's Work store that way.
  `--help` also opened the store. (GP H-3024)

## v4.0.3 — 2026-12-02

A patch release that fixes how Rev handles two loops running in one seat.
Store schemas, MCP tools, CLI and configuration are unchanged, and
`packages/runtime/MIGRATION.json` is the same as v4.0.2's, so moving between
v4.0.2 and v4.0.3 in either direction is a plain code selection.

### Fixed

- **A loop no longer waits forever behind a launch that another loop already
  finished.** If a loop restarts while another loop's session is still running,
  it holds its own launches until that session ends. It now also lets go once
  the other loop has finished that launch and the session has ended. Before
  this fix, the hold lifted only when the waiting loop finished the launch
  itself. The seat stayed live, but it never launched anything again
  (GP H-3023).
- **A loop's exit no longer erases another loop's `RUNNING` marker.** A loop
  now clears `RUNNING` on exit only when the marker names its own process.
  Before this fix, a second loop in the same seat erased the marker when it
  exited. `status` then reported the seat halted with no pid while its loop
  was still running (GP H-3023).
- **A loop started through a relative script path counts as running.** `ps`
  shows the path exactly as it was typed, but the marker records Node's
  absolute path. Rev now treats the two as the same command when the typed
  path is the end of the recorded one and the arguments are the same.
  Before this fix, Rev took the marker for a dead process and started a
  second loop in the same seat (GP H-3023).

## v4.0.2 — 2026-12-01

A patch release that adds the team overlay template. Helmo's code, store
schemas, MCP tools, CLI and configuration are unchanged, and
`packages/runtime/MIGRATION.json` is the same as v4.0.1's, so moving between
v4.0.1 and v4.0.2 in either direction is a plain code selection.

### Added

- **Team overlay template.** `agents/team/overlay-template.md` now ships
  beside the team core. This extends v4.0.0's "Portable role cores": the team
  core leaves bindings open, and the template lists each one an installation
  must fill. These are role names, the principal, the authority record and its
  grants, boundaries, home paths, session routing and an optional canary. An
  installation copies the template, fills each binding from its own records,
  and pins the result as the overlay layer beside `agents/team/core.md` in its
  composition lock. The template's `team.core.md` is that file. Grants, holds
  and boundaries are the installation's own. None of the company
  installation's overlays ship (GP H-2975, GP H-3011).

### Test tooling

- `scripts/test-env.mjs` treats EPERM from probing an exiting process group as
  an empty group. macOS returns it while the group's last members are
  unreaped, and the test wrapper then exited 1 instead of the run's own status.
  Development and test only (GP H-3008).

### Upgrading

Install from the tag (`npm ci`), rebuild, and restart every Helmo process,
including attended MCP servers. No data step is needed.

#### Commit coverage

This release is two commits on top of v4.0.1: the test-env fix, and the
template with the version bump and this section.

## v4.0.1 — 2026-12-01

A security patch release. It updates locked dependencies only. Helmo's code,
store schemas, MCP tools, CLI and configuration are unchanged, and
`packages/runtime/MIGRATION.json` is the same as v4.0.0's, so moving between
v4.0.0 and v4.0.1 in either direction is a plain code selection.

### Security

- `hono` 4.13.12 → 4.13.23 and `@hono/node-server` 2.1.3 → 2.1.11. Both
  reach Helmo through `@modelcontextprotocol/node` (the MCP HTTP transport).
  This fixes GHSA-46wx-v44x-9hh2, GHSA-4m76-xfj5-7975, GHSA-3gg2-335m-rxc6,
  GHSA-h7mg-cq63-vhpq, GHSA-4h7h-rv7c-7m2v, GHSA-qv5m-9pm6-hqp3 and
  GHSA-jpvv-r467-5p4w.
- `minimatch` 10.2.6 → 11.0.10 (GHSA-g3hv-75wg-m249). Its only dependent is
  the shell's `shadcn` development tool. `shadcn` moves to 4.23.1 inside its
  existing `^4.21.3` range, and that version's `ts-morph` 28 asks for
  minimatch 11. Helmo does not import minimatch itself.
- `cross-spawn` 7.0.6 → 7.1.2 (GHSA-ghv9-86vm-4v8m).
- `npm audit` reports no known vulnerabilities in the lockfile.

### Upgrading

Install from the tag (`npm ci`), rebuild, and restart every Helmo process,
including attended MCP servers. No data step is needed.

#### Commit coverage

This release is one commit on top of v4.0.0: the lockfile update, the version
bump and this section.

## v4.0.0 — 2026-12-01

This cut takes a consumer from v2.0.0 to v4.0.0 in one step. It contains the
commits listed at the end of this section. Version 3.0.0 was a numbered
boundary on the company installation's own line and was never tagged or
published. Its changes are here, and the upgrade from v2.0.0 crosses both
boundaries at once. The major version comes from narrowed and changed writes
(see [VERSIONING.md](VERSIONING.md), "Version 3.0 boundary" and "Version 4.0
boundary"). It does not change the product's development stage.

### Breaking changes and upgrade steps

- **This upgrade is one-way.** `packages/runtime/MIGRATION.json` declares
  `data_compatibility: one_way` and `rollback.supported: false`. Work gains a
  nullable `tickets.obstacle` column, and holds keep an explicit kind. v2.0.0
  code ignores obstacles and clears holds when priority changes, so it would
  start or misqueue work that this release recorded as blocked. Selecting
  v2.0.0 code again is not a rollback. To go back, restore the Work and
  Roadmap stores, the Runtime roster, controls and release selection from one
  coherent backup taken in a stopped window before the upgrade. Keep the
  post-upgrade stores separately for reconciliation. The steps are in
  [INSTALLATIONS.md](INSTALLATIONS.md#upgrading-from-v200-to-v400).

- **Stop every old writer before the first v4 command opens the
  installation**, including attended MCP servers. A mixed old/new fleet is
  unsafe. Old code can create holds and ignores obstacles. MCP clients receive
  the new schemas only after their server restarts.

- **Ticket Hold is retired for new writes.** Any non-null `capacity_hold` on
  `helmo_update_ticket`, `helmo-cli update --capacity-hold` or the store is
  refused, and so are bounded releases sent by older clients. Existing holds
  keep their reason and their readiness effect. `capacity_hold: null` still
  clears one under its recorded disposition, and the migration clears none of
  them. Use `depends_on` for a real prerequisite, `obstacle` for a concrete
  impediment, and `not_before` for a date (GP H-2610).

- **A priority change no longer clears a hold.** Before 3.0, reprioritizing
  released a held ticket. Release a hold explicitly instead.

- **Ended-claim repair takes an obstacle instead of a hold.** The Runtime's
  STOPped ended-claim repair now requires `obstacle {reason, resume_when,
  owner?}` where it took `hold {reason, provenance, reconsider_when}`. Its
  STOP, process, journal and exclusive-claim checks still apply. It neither
  resumes the worker nor clears STOP.

- **Workflow admission refuses a rejected or cancelled attempt.** A reclaim
  used to set a rejected attempt back to running. Attempts that advanced keep
  their round trips (GP H-2521).

- **The MCP tool schemas declare a different dialect.** The stdio servers moved
  to the v2 MCP SDK. Tool names, descriptions and argument keys are unchanged,
  but `inputSchema.$schema` now names JSON Schema 2020-12 instead of draft-07.
  The `execution: {taskSupport: "forbidden"}` field is also gone, because
  leaving it out already means no task support. A client that pins either
  stamp will notice. [COMPATIBILITY.md](COMPATIBILITY.md#which-mcp-protocol-revision-the-servers-speak)
  has the full comparison (GP H-2531).

### Added

- **Prerequisites, obstacles and readiness explanations.** Creating a ticket
  accepts `depends_on: [A]`, and `helmo_link_tickets` accepts
  `type: "depends_on"`. Both are spellings of the legacy `blocks` edge, which
  keeps its direction, data and removal. Reads add `depends_on` beside the
  unchanged `deps`. An `obstacle {reason, resume_when, owner?}` records a real
  impediment, independent of dates, human requests and dependencies; clear it
  with `obstacle: null` and a note. Omitting the owner makes the assignee the
  owner. `helmo_explain_readiness` and
  `helmo-cli explain --ticket H-n` return a bounded prerequisite graph with
  its actionable ends, underway owners, multiple causes, historical cycles
  and unknowns. The ordinary ready query remains the authority. The CLI also
  gains `link` and `update --obstacle` (GP H-2610).
- **Both MCP protocol eras.** `helmo-mcp`, `roadmap-mcp` and `helmo mcp` now
  answer the 2025-11-25 `initialize` handshake (and older revisions such as
  2025-06-18) and the 2026-07-28 `server/discover` envelope from one process.
  `helmo mcp` now enforces the tool-input element ceiling, which it lacked
  before. The Streamable HTTP surface remains 2025-11-25 only (GP H-2531,
  GP H-2524).
- **Informational notices.** `helmo_raise_notice` pins a fact for the operator
  to a ticket. It adds no event, so claims, readiness and wakes are untouched,
  and the notice outlives the ticket closing. The Work page shows unseen
  notices under "For your information" with a Seen button. Seen means seen,
  never approved. `helmo_acknowledge_notice` is withheld from unattended
  `rev:` sessions. CLI: `notices`, `notice-raise`, `notice-ack` (GP H-2526,
  GP H-2537).
- **Harness friction reports.** `helmo_report_friction` records an unexpected
  tool, permission, harness or context behavior. It writes no event and wakes
  no worker. `helmo_triage_friction` and `helmo-cli friction` page an owner
  inbox, where each report can be linked, dismissed or promoted to a ticket
  (GP H-2523).
- **A recent-work survey.** `helmo_recent_work` lists the newest completions,
  or with `mode: "changed"` changes of any status, grouped by roadmap project.
  It gives one short line per ticket, bounded at 100, with exact counts and a
  cursor. The store-wide Rev draw points its seat at it (GP H-2710).
- **Recurring templates can be paused, and they explain how they run.** A
  template's own future `not_before` pauses it without retiring it. When the
  date passes, exactly one catch-up instance spawns. An obstacle marks it
  degraded, and it keeps spawning. Every template read carries a derived
  `recurrence` readout: state, next due, any pending slot and what holds it,
  served, missed, cancelled and live counts, measured cost and recent
  instances. Nothing new is stored (GP H-2744).
- **`question_fingerprint` on a ticket read** with a pending question or
  action. This is the value `helmo_withdraw_human_return` requires (GP H-2900).
- **`notes_since_claim` on `helmo_update_ticket`.** When the caller holds the
  claim and someone else has noted the ticket since, the response carries the
  newest five of those notes. Otherwise the response is unchanged (GP H-2946).
- **Workflow administration through `helmo-cli`.** `workflow-install`
  (versioned with `--after`), `workflow-run-start`, `workflow-attempt-create`,
  `workflow-requirement-add`, `workflow-manifest-add`, `workflow-outcome`,
  `workflow-retry`, `workflow-cancel` and the read-only `workflow-show`. The
  administrator is the environment's `HELMO_ACTOR` acting as a human or
  orchestrator outside any Rev session. There is no MCP tool, and a store
  belonging to another installation is refused. See
  `packages/work/WORKFLOW-ADMIN.md` (GP H-2521).
- **Pinned context composition.** `rev composition inspect|upgrade|rollback
  --lock <file>` pins a seat's constitution and skills as layers at exact
  commits and writes the files the roster reads. Rollback restores only bytes
  it recorded. `composition/2` pins each layer to its own repository, and
  `composition/3` can deliver a single file at a fixed path, such as a
  repository's `AGENTS.md`. Hand edits, uncommitted sources and memory
  layered as context are refused (GP H-2520, GP H-2536, GP H-2976).
- **Context tracing.** `rev context-trace <seat> --launch <id> --reached`
  reports, for each configured source, whether it reached the session, how
  much of it, at which version and whether it was still present at the last
  call. `--before` and `--actions` answer the same question for one tool
  action, including nested Codex actions and across context compaction. The
  context viewer renders retained Codex tool inputs and recovers Claude
  transcript messages by native hash. Absence is claimed only from a complete
  record; otherwise it is reported as unknown (GP H-2518, GP H-2587,
  GP H-2588, GP H-2595).
- **Interrupting one launch.** `rev team interrupt <worker> --launch <id>
  --installation <name>` stops one exact active launch through its owning
  runner. STOP is kept in place before any signal is sent, and the command
  succeeds only when the session group is confirmed gone (GP H-2630).
- **An optional ticket workspace adapter.** A roster worker may name
  `workspace_runner`, an argv with an absolute executable, to allocate and
  release a per-ticket workspace. None is enabled by default. Allocation
  failures are reported by cause (GP H-2619, GP H-2668).
- **`REV_HELMO_VIEW_REMOTE_URL`** binds the remote Work link shown in health
  and Runtime data. The generated link remains the fallback (GP H-2577).
- **Portable role cores.** Seven cores ship as role text an installation can
  pin as the core layer of a composition lock, beside its own overlay:
  `agents/team/core.md` (shared team practice, 1.0), and
  `agents/<role>/core.md` for accounting 1.0, builder 1.0, editor 1.1,
  prime 1.1, research-lead 1.1 and researcher 1.1. One Builder core serves
  every Builder lane; lanes differ only in their local layers, which do not
  ship. Each is the text the company installation runs today. They are role
  text, not a supported role catalog. Pin them at this release's commit and
  upgrade them with the composition commands (GP H-2967, GP H-2971,
  GP H-3004).

### Behavior changes

- Rev `status` no longer reports READY WITHOUT PROGRESS, or opens a stall
  episode, for work queued behind a worker that is running another launch. A
  free eligible worker still makes it a stall (GP H-2905).
- A restarted or idle loop clears a shared-seat marker whose hold ended
  (GP H-2900).
- A process probe the OS denies is reported as unknown rather than absent.
  Stall records and occupied markers are kept, and no signal is authorized on
  an unknown owner. `rev redeploy` submits its request with that uncertainty
  stated (GP H-2532, GP H-2554, GP H-2567).
- A launch completes only after its process group is observed gone
  (GP H-2619).
- Launch prompts let a worker update records directly linked to its
  assignment within standing grants, while other workers' claims stay
  protected (GP H-2642). Fresh and resumed prompts direct blocked work to
  prerequisites and obstacles rather than holds (GP H-2566, GP H-2610).
- A Codex usage reading now gates until its own windows reset, so an idle
  Codex fallback is no longer read as unreadable usage (GP H-2972).
- A named provider whose runtime differs from its name now joins its host
  record correctly, and the context inventory lists empty polls apart from
  unjoined runs (GP H-2845, GP H-2702).
- **Work page.** Upcoming work is shown as an always-visible dependency tree,
  prerequisites first and one row per ticket, within the restored categories.
  Ready shows dependency waits. Date-only waits sit in Scheduled, soonest
  first. The backlog shows routing and can be filtered by lane, with header
  counts that match (GP H-2602, GP H-2612, GP H-2658, GP H-2660).
- Served Work and Overview documents read the ticket store once per request.
  Overview no longer re-parses the event log for first claims. Finding a
  stream's seat no longer sums the stream's spend, so creates and handoffs no
  longer slow as a stream grows (GP H-1400, GP H-2505).

### Fixes

- Clicking Seen on the public Work page now reaches the notice route. A failed
  request shows the server's status rather than a JSON parse error
  (GP H-2537).

### Company installation adapters

These are Good Plumb's own supervisor passes. They run only while the
`intake_preparation` opt-in is set, and other installations are unaffected:
a refinement-preparation executor that is exclusive with the generic pass, a
handoff that turns a client building request into one Builder assignment,
per-project preparation inputs, research handoffs filed under the live
client-work project, and publication of the intake agent after its result
(GP H-2046, GP H-2129, GP H-2343, GP H-2394, GP H-2445).

### Development

The test wrapper loads a certified build when one matches the checkout. It
ends leftover process groups and keeps TMPDIR short enough for tsx's socket.
A live-floor check reads deployed Work documents. Browser proofs cover lanes
and dependency rows. An offline direct-API worker experiment is kept, but none
of it ships (GP H-2505, GP H-1400, GP H-2525). The checkout documents its
remotes (GP H-2498). The v2.0.1 development opening on the public line is
merged without its version bump, which this release supersedes. `npm test`
now fails when a tracked file gains an operator home directory, a company
checkout path or home, or an operator host outside a counted allowlist
(`scripts/private-anchors.mjs`, GP H-2996). It reads the tree only, not
commit messages or history.

Commit coverage (v2.0.0 through the release source; this cut's own
metadata commit excluded):
`56a727c`, `8bc0dee`, `6bbdb24`, `2195c48`, `db803e5`, `a058aee`,
`6740fe2`, `ad0faeb`, `e3b2e1f`, `010f2d2`, `835f53d`, `c782980`,
`eb24bdc`, `b399caf`, `4b989c7`, `e1b0091`, `3d3983e`, `76a170b`,
`63966a2`, `b42d953`, `ef0f163`, `ffb86f2`, `f2bbf4c`, `ca80b95`,
`e70c91f`, `edc0f12`, `8363ec5`, `722db7a`, `47d0d99`, `577fa0c`,
`570dc46`, `66fa271`, `2b42caa`, `c675900`, `2ab913c`, `15618be`,
`5f47d27`, `d713c3f`, `87bc0b1`, `1c0f0be`, `b940d4a`, `8b6b87d`,
`2ac60a1`, `d0f64ed`, `f4e0044`, `0417f5a`, `5b80d33`, `27e1606`,
`2eb4f84`, `42f5bed`, `e897b27`, `6aaa460`, `bc98c94`, `cf212d9`,
`9ec8441`, `f672849`, `f281b37`, `9710090`, `2f393d6`, `6b48bba`,
`f9fad6e`, `898c58f`, `db11280`, `e60111a`, `7f4472c`, `4c463a7`,
`c670d20`, the public line's `5d4efaa` (merged in `5ff2053`), `7c281ca`,
and the release commit itself, which carries the private-anchor check
(GP H-2996), brings the role cores to the adopted texts (GP H-3004) and
records this coverage.

## v2.0.0 — 2026-11-04

This cut includes the runtime, work and roadmap changes since v1.0.0 — the 94
commits listed at the end of this section. The major version marks the
compatibility changes immediately below; it does not change the product's
declared development stage. Everything under the later headings was written as
the work landed, against the intermediate releases this estate ran through; a
consumer coming from v1.0.0 reads the breaking section first.

### Breaking changes and upgrade steps

- **A ticket's history and its description are pages now, not the whole
  record.** `helmo_get_ticket`, `helmo work get` and
  `GET /api/v1/work/tickets/H-n` return one bounded page of events — newest
  first, where the old order was oldest first — and the ticket's own state
  bounded the same way, beside a `history_reading` and a `state_reading` that
  say where the page sits and what was withheld. A caller that treated
  `events` as the complete log, or `body` as the whole description, now reads
  a part of each; walking `next_cursor` to null visits every event exactly
  once, and the body's pages are contiguous from byte 0. The two tables in
  [COMPATIBILITY.md](COMPATIBILITY.md) say exactly what an unchanged caller
  still gets. The in-process readers `store.getEvents` and `store.getTicket`
  are unchanged and still answer whole.

- **A ticket may now carry a `brief`, and that is where the authority is.**
  The field is additive and nothing was back-filled: every ticket written
  before this release reads `brief: null` with `state_reading.authority:
  "body"`. This release's two schema changes are both additive nullable
  columns — `tickets.brief` in Work and `projects.readiness_basis` in
  Roadmap — and v1.0.0 reads a store carrying them: measured against the
  v1.0.0 build, a ticket read carries `brief` through as the raw stored text,
  nothing in that build keys on it, and that build's own writes leave it
  intact.

- **An unattended loop is no longer offered, or allowed, two of the tools.** A
  server bound to a `rev:<seat>` session omits `helmo_answer_ticket` and
  `helmo_set_workstream` from `tools/list`, and the store refuses both from
  such a session whatever kind the caller states for itself — the stamp is the
  one field a caller cannot write for itself. `set_workstream` reads that
  server-bound stamp as well as the actor kind. Attended sessions,
  orchestrators, the operator and remote callers are untouched. A loop that
  was calling either reaches instead for `helmo_withdraw_human_return`, or a
  note and a `not_before`; a harness that asserted the catalog's size sees two
  fewer tools on a stamped server.

- **`rev session-spec --session rev:<seat>` exits 1** where it used to warn and
  compose the session anyway. A loop mints that stamp inside `runSession`, so
  the stamp arriving here could only be another caller borrowing the seat's
  hold — and since the refusal above reads that prefix alone, borrowing it is
  how the gate would be shed by spelling. The refusal names what to sign as.

- **Every launched session now carries `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`**,
  set by the launcher over whatever the inherited environment said, for every
  runtime and with no per-seat opt-out. An installation that wants the host's
  own memory channel open to its agents does not adopt this release; the way
  back is a rollback, which is supported.

- **`/api/v1/work` and `/api/v1/overview` no longer carry every ticket**, and
  `?whole=1` serves the closed archive one 200-row page at a time. The field
  set of an HTTP document is internal under [VERSIONING.md](VERSIONING.md), so
  this is notice rather than a versioned promise: a reader that needs the whole
  list takes it from the store — `workTickets()` in process, or
  `helmo_list_tickets`.

- **Product acceptance has a fourth state, `owner_assured`.** A reader keyed on
  `state === 'accepted'` is unaffected by design, because an assured completion
  never reads as accepted. A reader that enumerates the states, or that treats
  everything not `accepted` as pending, should know the value exists and what
  it means: the delivery owner's own attributed assurance, recorded where the
  independent review it would otherwise wait on has been retired.

The upgrade steps, the backup boundary and the recovery route are in
[INSTALLATIONS.md](INSTALLATIONS.md#upgrading-from-v100-to-v200).

### Added

- **A completion may carry the owner's own assurance, and it reads as its own
  state.** Every product-acceptance state was reached through a verdict, and a
  verdict is by construction somebody other than the author. Where an
  installation retires its standing reviewer roles, an offer can therefore
  never leave `pending/missing_verdict`: a publication gate reading this record
  holds forever, and the delivery owner's only remaining routes are a
  fabricated PASS or a push around the publisher (H-3895). So
  `record_product_completion` now takes an optional `owner_assurance` — the
  substantive checks the owner actually ran on exactly those refs, plus
  `decided_by` / `source` / `quote` for the decision that retired the
  independent review, the same shape and the same reason as Roadmap's
  `operator_direction`.

  It projects as a **fourth state, `owner_assured`**, and deliberately never as
  `accepted`. **Consumers: this is the compatibility fact.** Every reader keyed
  on `state === 'accepted'` means "somebody other than the author judged this"
  and keeps refusing an assured completion — a gate that means to honour one
  has to say so in its own code, with its own policy on the record. Nothing
  about an existing record changes, `acceptance-check` still exits zero only
  for independent acceptance, and an installation that never records an
  assurance sees no difference at all. An assured completion is not a hold, so
  `acceptance-holds` passes it over; `acceptance-coverage` reports it with an
  empty reviewer list, which is the honest answer.

  Four rules keep it from becoming a self-signed PASS: it is its own state; it
  answers only the gap where nobody judged the offer, and any verdict against
  the completion takes the decision back off the owner; it rides on the
  completion event, so a new manifest needs a new assurance; and it is refused
  whole if any field is missing, because an assurance without its authority is
  a seat asserting its own. It is explicitly not a quality bar — no record can
  establish that the checks were run. It makes the claim explicit, attributed
  and immutable, and leaves the enforceable half in the publication gate that
  re-runs the scanners against the same refs. Contract: crew
  `projects/r39/VERDICT-SET-CONTRACT.md` §2.7.

- **A ticket's history and its description are now served as pages, and
  `brief` is where the authority is.** Above a host-owned size a tool result
  does not arrive truncated — it arrives as a failed tool call with no
  preview, and agents fell back to shell excerpts of a saved file, reading
  whatever the first few thousand characters happened to be (H-3897). Measured
  on the record that found it: 31,870 events with one ticket holding 12 MB of
  them and a single event of 476,798 bytes; and 3,945 tickets whose state
  reached 272,387 bytes, one body alone being 236,295. Of 162 observed
  spills, 145 were the state rather than the log. Both halves are now bounded
  through **one reader per half** — `store.getEventPage` and
  `store.getTicketState` — behind all four surfaces: the MCP tool, `helmo work
  get`, `GET /api/v1/work/tickets/H-n`, and the dashboard. One reader on
  purpose: the human view and the agent-facing output were asked to consume
  the same contract, and four independent answers is how one of them ends up
  wrong.

  The log pages newest first, because a reader that truncates an oldest-first
  log loses the obligations recorded since. The body pages in document order
  with byte cursors, and walking them reproduces it byte for byte — verified
  across every ticket of the record. Any other oversized field is withheld as
  `{elided: true, path, bytes, sha256, head, read}`: keys are never touched,
  so which fields a ticket has stays legible, and `read` is the command that
  prints the value whole.

  What a page cannot answer is which end of a year-old body is the truth, so
  nothing guesses. A ticket may now carry a **`brief`** — an authored current
  record of its objective, the obligations and decisions still live, what must
  hold for it to be done, where it stands and what blocks it — capped on write
  so it is always served whole, which is what lets a reader trust it without
  paging anything. Nothing was back-filled: every existing ticket reads
  `brief: null` and `authority: "body"`, because the division between live and
  discharged is the author's to make. `state_reading` and `history_reading`
  say where the authority is, what was withheld, and whether what arrived was
  the whole of it; `brief_reconciled` says when a brief has fallen behind the
  work. The contract change for callers outside the repo is the two tables in
  [COMPATIBILITY.md](COMPATIBILITY.md).

  `helmo work get` and `helmo work update` now DECLARE all of this in their
  own `--help`. They already took it; the usage text named none of `get`'s
  eleven flags and neither `--brief` nor `--uncertainty-note` on `update`, so
  the paging and the refetch route were discoverable only by reading the
  source — 18 flags across four commands, plus `delivery-scope`, which had no
  usage line at all. The suite now checks each command's usage block against
  the table of flags it accepts, so the help cannot drift behind the code
  again.

  What finally made it fit is worth saying, because three plausible answers
  did not. Budgeting the two halves separately left the two readings and the
  response envelope uncounted; carrying whole elision markers in a reading as
  well as in the payload duplicated 10,712 bytes on the heaviest ticket; and
  adding headroom for the rest failed because a reading's size depends on the
  page just built. The MCP envelope's one space of indentation was a further
  8,881 bytes on that response — a response measured as inside its budget and
  received over the ceiling. So the bound is now a measurement of the artifact
  that arrives: the reader trims until what it returns fits, against a ceiling
  the calling surface names from its own serialized text. Over every ticket of
  the record in both formats — 7,890 responses — none is at or over the
  46,695-byte ceiling, where ten were before.

- **Team shows what each seat is REQUIRED to start with**, beside what it is
  configured to carry, from one versioned contract per agent. The inventory
  Team already drew says which files the roster names; it could not say whether
  the roster names what the constitution demands, and that gap is the incident
  it was built after (H-3896): four seats carried the directive, no roster
  entry named the body, and the page showed a complete-looking composition the
  whole time. `required-context.ts` now owns one record — every declared item
  with its kind (required, conditional or advisory), the file that answered to
  its name with that file's bytes and sha256, which index claimed a chapter,
  and a `version` over the lot — and the launcher's refusal is a projection of
  that same record rather than a second derivation beside it. Each route is
  stated: the roster route refuses and names the line that fixes it, the ad-hoc
  route composes what it resolves, and `summon` is declared unsupported rather
  than left silent. A refused seat shows on its row and in a page alert, so a
  refusal no longer needs every member opened to find. It is policy, not a
  receipt: nothing here claims a session received anything, and run evidence
  names `version` to say which reading of the policy it is evidence about.
  A conditional read whose path nothing answers to is now visible too — amber,
  not a refusal, because the profile made that read conditional (H-3915).
- **And Team now shows whether a real run actually received it**, in its own
  block beside that contract, because a correct configuration is not evidence
  that any session was handed anything — which is precisely how H-3896 ran
  unseen. Every launch now records the contract it ran under on its startup
  receipt; the files a contract is derived from can be edited the minute a
  session ends, so the launch is the only moment that reading can be taken.
  The surface then joins one NAMED settled launch's records to the contract and
  keeps two questions apart. Which policy the evidence is about — matched,
  mismatched or unknown — where a mismatch means a doctrine file moved since
  that launch and takes no colour. And whether the run got what was required —
  confirmed, contradicted or unconfirmed — from the bodies in that launch's
  composition and the host's own retained prompt. A seat with no settled launch
  reads `no run measured` in amber rather than inheriting the contract's own
  verdict, a host that retains no prompt reads unconfirmed rather than
  confirmed, and a launch recorded before this release is compared against
  today's derivation with that weaker basis stated — so a seat whose newest
  evidence predates a roster fix is reported as possibly predating it, not as
  broken now. A contradicted run shows on its row and in a page alert, kept
  separate from the refusal alert because the two can disagree.
- **Fixed** in the same derivation: a sentence classifier that could not see a
  line boundary. Two directives in consecutive bullets read as one sentence, so
  the second inherited the first's anchor — which would make a conditional read
  a launch obligation and refuse the seat (rc 78) over a body nothing required
  it to carry. No profile in either roster is worded that way today, which is
  why nothing caught it; both runtimes now break on sentence punctuation
  followed by any whitespace and on a list item's own start.

- Every launch on the Claude path now leaves a **startup receipt**: what that
  run actually received, recorded at the moment it was handed over rather than
  reconstructed later from whatever the files say now. Each receipt carries the
  run/seat/task identity and the evidence its ticket association rests on, the
  provider, model and adapter versions, the ordered sources with a hash per
  file and the repository commit each sits in, the channel each arrived
  through, and the exact bytes — retained in this installation's own
  content-addressed store, because the host CLI's transcript can be pruned and
  a path that may be pruned is not retention. The composed prompt is not stored
  twice: it rebuilds from the per-source bytes and is checked against the hash
  taken at launch. At settlement the host's own record is read, and whether it
  contains those exact bytes is recorded as a separate claim from having
  recorded them. `rev startup-context` reads the receipts for a seat, a launch
  or a ticket; `--diff` compares two runs and answers in file names, which the
  host's own record cannot do because it retains the prompt whole; `--prune`
  reports what the 90-day retention policy would drop and deletes nothing until
  `--apply`. Supplied and discovered sources stay separate claims, neither is a
  claim the session read them, a recording failure writes a receipt saying so
  rather than leaving an absence, and what a session read later or kept after a
  compaction stays named as unmeasured.
- `rev context-coverage [seat] [--no-inventory]` answers whether this
  installation's account of what each agent loads is still TRUE. The Team
  inventory says what the roster is configured to supply; it cannot say whether
  that still matches what a session was handed, and it goes stale silently — a
  host CLI upgrade that renames the request shape it retains, or a roster change
  that adds a skill, invalidates part of it with nothing going red. The check
  takes each seat's most recent settled launch on the Claude path and makes five
  assertions, each failure carrying its own repair line: the session has an
  observed provider session id; the host record that id names exists and parses;
  its retained request shape is readable; its recorded working directory matches
  the roster's; and the bytes this installation composes today are retained
  verbatim inside that launch's prompt. It adds no collector — the roster, the
  launch journal and the host CLI's own transcript are records that already
  exist — and it keeps four things apart: today's sources from one launch's own
  evidence, a supported path from an unsupported one (a Codex loop and a named
  summon stay visible with the reason rather than absent), sources that have
  moved on (`changed`, a normal event) from an assertion nobody could make
  (`stale`), and an exact byte match from a resemblance — an edited file whose
  opening survived is not the same file, and when the bytes differ the finding
  is that they differ plus the limit that the host record retains the prompt
  whole and no per-source hash, so WHICH source moved is not in it. The command
  exits non-zero when any path is `stale` or `error`. The same check runs after
  every launch settlement on that path and writes its state to the loop's event
  trace; `state/<seat>/context-coverage.json` keeps the last SUCCESSFUL check,
  so a failing one writes nothing and the previous success says how long the
  account has been drifting.

- **Three commands that read what a session was actually given**, the audit
  surface the context work of this release rested on (R-55, R-56).
  `rev context-trace <seat>` reads one host record and answers per model call:
  what was in that call's context and where each part came from (`--at`), what
  entered, what was dropped and what a compaction replaced (`--changes`), and
  which part of which call held a given string (`--find`), with
  `--json --verbatim` as the export an audit reads — every retained content
  block and every whole tool definition as the host wrote them.
  `rev context-inventory [seat]` rolls the same reading up over a window: what
  each seat's runs were given and in how many of them, and with `--acquired`
  what those runs fetched, by kind and by distinct source. `rev summons` lists
  the named summons an installation can see at all — a summon has no launch, so
  there is no journal row to join, and the reading comes from the operator's own
  opening words and the canary the summoned profile reproduces, kept as two
  separate claims with `protocol: absent` where a role was named and no canary
  came back. All three read records that already exist and add no collector.

- **A readiness verdict may be recorded by the description's own shaper, under
  a go the human has already given.** The shaper-cannot-judge rule protects one
  failure — the human committing on text only its author read — and where he
  has already given the go himself that failure is not available, so the store
  was refusing to record a decision that had already happened.
  `roadmap_record_readiness_verdict` now takes an optional `operator_direction`
  (`decided_by` / `source` / `quote`) that lifts the same-shaper refusal and
  nothing else: every field is required once the key is present, the verdict
  stores as `operator_directed`, `ReadinessReview.independent` reads false, the
  project row carries `readiness_basis`, the go event copies it, and The List
  prints the caveat beside the word it qualifies. A project read projects
  `readiness_basis` only beside `shaped`, where it means something — a row
  reshaped under an older build keeps its last basis in the column, and
  surfacing that as a current fact is what the qualifier is for.

### Behavior changes

- **An unattended Rev loop is no longer offered the two tools Helmo refuses
  it.** A `rev:`-stamped server omits `helmo_answer_ticket` and
  `helmo_set_workstream` from `tools/list`: an answer records the human's
  decision and nothing downstream can tell an agent's from his (H-3591,
  H-3612), and steering the budget or seat of the stream you draw work from is
  the failure that field exists to prevent. Measured across 194 unattended runs
  before the change, the two were supplied 161 and 149 times and called zero;
  they are 5,094 bytes — 8.2% of the Helmo catalog, ~1,733 tokens — that a loop
  re-read on every call it made (H-3900). This is the H-3896 lesson applied to
  tool schemas: stop advertising a delivery that cannot happen. Attended
  sessions are untouched, and so are remote callers, which bind no identity.
  The catalog reads the same predicate the store refuses on, so the two cannot
  drift apart, and both refusals still stand for a loop reaching either through
  the CLI.

- **`set_workstream` now refuses an unattended loop on the server-bound
  stamp**, not only on the stated actor kind. The kind is the caller's to
  state, and that is exactly how the answer gate was shed before H-3612: a loop
  calling itself an orchestrator passed. Measured on the live record before
  this was used as a gate — of the 23 `workstream_set` events it holds, zero
  are `rev:`-stamped; every one is a human or an attended orchestrator relay —
  so it refuses nothing the record shows anyone legitimately doing. The
  existing agent-kind refusal is unchanged beneath it.

- **Every launched session now carries `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`**,
  which suppresses the claude host's offer of a memory directory of its own.
  The host derives that directory from the session's REPO ROOT and names it in
  the system prompt, while the project setting that closes it is read from the
  session's own CWD — so an estate whose seats live in subdirectories of one
  repository can have the switch configured at the root and have it apply to no
  seat session at all, which is what crew measured over 65 days and roughly
  2.75M tokens of instruction naming a destination its own guard denies
  (H-3899). Suppression, not a refusal: it cannot stop a launch, it changes no
  file, and a session whose own instructions name a corpus is unaffected. It
  reaches every roster that adopts this release, including installations whose
  operator may want the host channel. There is deliberately no per-seat
  opt-out: the launcher's value outranks an ambient
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=0` in the environment it inherited, so the
  way back is rolling the release back. Set for every runtime rather
  than the claude path alone: the variable is inert in a codex session, and a
  seat whose choices rotate between runtimes would otherwise be covered or not
  depending on which route woke it.

- `/api/v1/work` no longer carries a top-level `records` array, and
  `/api/v1/overview`'s `records` carries its four area cards alone instead of
  every ticket spread in behind them. The array held the whole store on both
  routes — 98.4% of the Work document and 99.9% of Overview's, and nothing in
  the dashboard drew it — so a 3,513-ticket installation served 15 MB on each
  poll, four times a minute, twice over. The Work document's `record.rows` is
  what the dashboard draws and `record.total` is the store's size; the detail
  route `/api/v1/work/tickets/H-n` is unchanged. A reader of these documents
  that needs the whole ticket list should read it from the store (Work's
  `workTickets()` in-process, or `helmo_list_tickets`). The field set of an
  HTTP document is internal under [VERSIONING.md](VERSIONING.md); this note is
  here because the route is spelled `/api/v1/` and a reader may have treated
  the shape as versioned.
- `/api/v1/work?whole=1` serves the closed archive one page of 200 rows
  instead of the entire terminal record, which grew without limit as an
  installation aged. `record.archive` carries `cursor`, `limit`, `returned`,
  `closed_total` and `next_cursor` (null at the end), `&cursor=N` asks for the
  next page, and the dashboard draws both ends of the walk with its position
  in the archive. A `?whole=1#H-n` link to a closed ticket of any age still
  resolves: the application passes the fragment through as `?ticket=H-n`,
  which pins that row whatever page it would otherwise fall on.
- **Retained startup content is now deleted without being asked.** The 90-day
  horizon used to hold only as long as an operator remembered to type
  `rev startup-context --prune --apply`; the supervisor's periodic pass now
  runs the same walk once a day and applies it, dropping blobs no receipt
  inside the horizon references. The walk is reference-counted over the
  receipts, never keyed on a blob's own age, so two launches far apart can
  share one copy; content written or reused in the last hour is held, because
  a launch writes its blobs before the receipt that names them; and a receipt
  is never rewritten by expiry — a reader past the horizon is told the policy
  dropped the content. `--prune` on its own still reports and deletes nothing.
  An operator who was relying on content surviving past 90 days because
  nothing collected it should know that it no longer does.
- **`rev startup-context` exits non-zero in two more cases.** A selector that
  named one thing and matched nothing (`--launch`, or `--ticket`) is now a
  refusal with a named line on stderr rather than an empty reading at exit 0,
  so a script can tell "no such launch" from "nothing to say"; and a reading
  whose status is `degraded` — a `partial` receipt, as well as the `failed`
  and `lost` cases — now exits 1, because a store obstructed on every launch
  records `partial` for ever and a health probe that stays green through that
  cannot see the failure it exists for. A bare seat or installation read of an
  empty store still exits 0: zero receipts is the right answer while a fleet
  has not launched. Wrappers that treated any exit 0 as "receipts fine" need
  no change; wrappers that treated exit 1 as "command broken" do.

### Fixes

- The dashboard's accessibility and layout gate certifies again. Each of a
  seat's three execution-policy axes now renders inside its own
  `data-axis="<name>"`, and `verify-ui.mjs` addresses them one at a time. Its
  claim that an *enforced* authorship policy takes no colour was written when
  authorship was the only axis in that block and counted colour markers across
  the whole of it, so the memory axis's correct amber — an open host-memory
  channel at a cwd with no settings file — read as an authorship badge and
  failed the run. The check that holds 48 layouts to WCAG 2 A/AA with axe-core
  therefore certified nothing for two commits, including the one `2026.11-9`
  serves. The claim is now scoped to the axis it is about, and the two axes
  that had shipped with nothing on this surface asserting them are covered:
  both memory readings, the launcher's override, the withheld-tool list as a
  whole, and the served `axes` line.
- A release activation no longer kills the loops of the fleet it replaces. The
  produced-check at the end of each iteration was the last Helmo read a loop
  made and the only unguarded one, so an activation landing mid-iteration took
  the outgoing loop down with an uncaught stack trace that named the outgoing
  release — unreadable, in a log, against a fleet genuinely running stale code.
  Rev now recognises "the release set moved under me" as its own condition:
  the loop logs `release-set-moved` with both release paths, counts the
  iteration as no production and idles, and the supervisor's poll-time resume
  and recovery checks report it in place of their own failure and say once on
  the console that the process can no longer read Helmo until it restarts on
  the selected release. The coherence check itself is unchanged and still
  refuses every call from a tree that is not the installed release.
- A session trace keeps a run record whose measured window names a test result.
  A seat's attribution window groups Work events by their row id, and a
  recorded test result's row id is the suite's own name rather than a ticket;
  the reader refused the whole launch entry over one such row, so every
  session that recorded a test result lost its provider, model, timing and
  usage and was counted only in `malformed_launch_records`. It now keeps the
  entry and drops the rows that are not ticket ids, which recovers 37 existing
  records on this machine, and the writer filters the same rows so a suite
  name can no longer be the primary ticket a session's metered spend is
  charged to.
- The release floor can fail again on the surface the product actually serves.
  `API_FLOOR`/`overApiBudget` measure the served JSON, and
  `packages/work/test/api-floor.test.ts` runs them on stores of 1,000 and
  10,000 closed tickets; its load-bearing case is that the document does not
  grow with the store. The HTML render-time budget remains without a runner
  and is named as such in `packages/work/DEV.md`.

### Security

- An answer written by an agent is now held apart from the operator's own.
  `helmo_answer_ticket` refuses a Rev loop iteration outright — a loop
  iteration answering a question addressed to the human writes a decision in
  his voice that every later reader takes as his — and names the two routes
  that cover what those answers were actually doing:
  `helmo_withdraw_human_return` for an ask that was mistaken, duplicated or
  already decided, and a note plus `not_before` to park the work from there.
  Attended sessions, orchestrators and the human are unaffected: relaying his
  words with a person present is ordinary and stays allowed, and an attended
  session that stamps a session string of its own (`desk:`, a voice relay, a
  bare uuid) is attended, not supervised — only the `rev:<seat>` stamp Rev
  itself writes is refused. The refusal reads that stamp and nothing else: it
  is the one field a caller cannot state for itself, so an iteration calling
  itself an orchestrator or the human is refused the same way. Where it is
  allowed it is now disclosed — `last_answer` carries `relayed_by_agent: true`
  whenever the answering actor was agent-kind, and a new hygiene check,
  `agent_relayed_answer`, reports each agent-written answer of the last seven
  days with the answerer, the actor whose return it replies to, the session it
  came from, and whether the answerer had shaped the ask by filing the ticket
  or writing the body the question stood on. It names that session plainly;
  calling a stamped session supervised would have reported a desk sitting the
  operator was present at as an unattended loop. It is the one check besides
  `spend_anomaly` that `helmo_dispose_hygiene_finding` accepts on live work,
  since a relay cannot be undone by working the ticket; a disposition answers
  for the relays it saw, so a later one is reported again.
- `rev session-spec` refuses `--session rev:<seat>` instead of only warning
  against it. The command composes a seat's session for a consumer that is not
  that seat's loop — a loop calls `runSession`, which mints the stamp itself —
  so the stamp arriving there could only be a consumer borrowing the seat's
  hold and, since the answer gate above reads that prefix alone, shedding the
  gate by spelling. It was prose a caller could ignore in the same breath as
  the usage line that offered it; it is now an exit 1 naming what to sign as.
  Nothing in the estate passed it, so no caller changes.
- The remote MCP entry (`packages/work/dist/remote.js`, not launched by any
  install step) answers `413` to a request body over 4 MiB instead of reading
  it in full, and both tool surfaces refuse a `tools/call` whose arguments
  carry more than 10,000 array elements and object members. Together these
  close GHSA-46jr-4wx8-v453, where one HTTP request inside the size limit can
  exhaust server memory during validation: the entry used to concatenate the
  whole body itself and hand the transport a pre-parsed object, which is the
  one branch that skips the transport's size check, and the SDK's element
  ceiling is off until a server sets it. The surface was already gated by a
  shared bearer token checked before any SDK parsing, so an unauthenticated
  caller never reached either path.
- `@modelcontextprotocol/sdk` ^1.32.0, `vite` ^8.3.3 and `vitest` ^4.1.12 are
  the new floors, and the lockfile re-resolves `ip-address`, `zod`, `undici`,
  `body-parser`, `fast-uri`, `shadcn` and `@vitest/mocker` onto their patched
  versions. The vite and vitest advisories are dev-server and browser-mode
  issues that no install path runs; the per-advisory reasoning for each is
  recorded with the release.

  **The audit reading this release ships with is dated, because an audit
  always is** — advisories are published on their registry's clock, not on
  this repository's. At the release candidate on 2026-11-04, `npm audit`
  reads **0 vulnerabilities over the production tree** (`--omit=dev`) and
  **6 with dev dependencies included** (2 low, 4 moderate): `shadcn` →
  `@shadcn/registry` → `deepmerge` prototype poisoning, whose only fix is a
  semver-major `shadcn`, and `ts-morph` → `@ts-morph/common` → `minimatch`
  glob amplification, whose fix is available and not taken here. Both chains
  are build-and-generate tooling that no install path and no running service
  loads, and neither is bundled: nothing in `dist` resolves either. They are
  deliberately not fixed inside a frozen release candidate — a dependency
  move is its own batch with its own suite — and an installation that wants
  the dev tree clean can take `npm audit fix` on the second chain itself.

### Fixed

- **The next step of a chain no longer needs anybody's touch to start**
  (H-3646). The self-triage rule withholds work an agent filed for itself until
  a second pair of eyes judges it, and the sanctioned way to say "this is mine
  and I am starting it" is to create the ticket `in_progress` — which the next
  step of a chain cannot do, because it is filed behind the work it waits on.
  That left it with no honest form at all: withheld from its filer by the rule
  and from every other seat by the reservation a seated workstream gives it. On
  H-3582 that cost two sweeps by another seat and a `needs_human` marker asking
  the operator for a decision he had already made. Work filed already
  blocked now releases to its filer when the last blocker it declared closes,
  and the same close is a wake edge, so the seat learns its chain can continue.
  Three conditions keep it from becoming a way around the rule: the blocks edge
  must carry `at_filing`, the marker `createTicket` now puts on the edges a
  filing declares, so standing backlog cannot be linked to an open ticket after
  the fact; the blocker must have been open at filing, because a dep on
  finished work was never a wait; and the blocker must not be the filer's own
  untouched filing either, because closing your own ticket is never gated, so
  the first two conditions alone let an agent file a disposable blocker, file
  anything behind it and close the blocker itself — a release with no second
  pair of eyes anywhere in it (H-3740). A release therefore inherits the
  blocker's judgment rather than manufacturing it: a chain flows once it is
  rooted in work somebody other than the filer has seen, and each released step
  then roots the next, however long the chain. What is deliberately not checked
  is who closed the blocker — a seat normally finishes its own current step, so
  that test would have refused the case rather than the bypass. Edges linked
  before this shipped carry no marker and release nothing.

Commit coverage (v1.0.0 through the release source; this cut's own
metadata commit excluded):
`a850c96`, `be4b961`, `fe2bd68`, `42402c2`, `3f5067f`, `83899c0`,
`67e8a80`, `39cc4f4`, `3593a1d`, `ac9a02d`, `4be8177`, `c17d3ea`,
`08a454a`, `3c0faeb`, `f210dc8`, `da943db`, `4d894e5`, `655d936`,
`034d4e1`, `8d947b9`, `2dee611`, `875d7f2`, `36e4b58`, `46cf7d6`,
`a03632e`, `ad74265`, `53c5543`, `92ddf27`, `3eadd2f`, `8b6a00f`,
`c0c6d24`, `5d6dcf7`, `f0e0d70`, `d24482a`, `9fa1036`, `fd07f5f`,
`9298571`, `7e59843`, `224d272`, `1a0c63a`, `44d0c2c`, `a61d48f`,
`370c887`, `aef3613`, `167949c`, `97fefb8`, `c403986`, `b162b06`,
`54cc692`, `ed2d6eb`, `93ed755`, `ff14275`, `bd12db1`, `afcbee3`,
`8f72854`, `40f73c0`, `cf7e483`, `3768073`, `c6ed39c`, `c810f0b`,
`49e1329`, `bb1ddb0`, `efeb6cd`, `ba9e6c9`, `40bd8de`, `346304b`,
`9de8197`, `75369dc`, `32eac8e`, `031b92b`, `9513b28`, `16f4e63`,
`635e1fb`, `d04c4fa`, `162f048`, `36d237b`, `9e6d060`, `1884844`,
`b8c97f7`, `0e1617d`, `7ff8e69`, `4cc15ac`, `71dbe10`, `57aebca`,
`2c512f8`, `2eee599`, `bb1594b`, `9081d08`, `607bea4`, `55b2802`,
`f6b4583`, `ff21f0a`, `e390556`, `7b2a6e5`.

## v1.0.0 — 2026-10-22

This cut includes the integrated runtime, work and roadmap changes since
v0.12.1. The major version marks the compatibility changes below; it does
not change the product's declared development stage.

### Breaking changes and upgrade steps

- Roadmap MCP status inputs now use `Proposed`, `Planned`, `Active`,
  `Monitoring`, `Completed`, `Paused` and `Canceled`. Update clients that
  send the old lowercase status values. Readiness is a separate field;
  `roadmap_set_ship_next` now records `Planned`, and a subsequent update
  records `Active` when work begins. A readiness verdict changes readiness,
  not status. Hiding a finished record uses `archived: true`.
- Existing Roadmap rows and events remain readable without rewriting them.
  The optional `roadmap-migrate r46` command prints a migration plan; only
  `--apply` writes it. Archived rows require the installation's own
  `--judgments` file. No migration decision is inferred from a record id.
- Automated `helmo release upgrade`, `rollback` and `activate` commands
  must pass `--ticket <record-id>`; an interactive terminal with no supervised
  loop stamp remains accepted without it. Update unattended wrappers before
  adopting this release. Release status reads are unchanged.
- Explicit charter ids must be `OBJ-n` or `BET-n` with a safe integer suffix.
  Invalid ids now refuse rather than corrupting the next minted id.
- Back up Work and Roadmap stores, the roster, controls and release selection
  before any new-version command opens the installation. Version 1.0 writes
  Roadmap statuses, readiness and health events that v0.12.1 cannot interpret
  faithfully. The shipped migration declaration therefore refuses automatic
  code-only rollback. Recovery requires stopping writers and restoring a
  coherent pre-upgrade backup with its matching code and configuration;
  writes after that backup need separate reconciliation. See
  [INSTALLATIONS.md](INSTALLATIONS.md#upgrading-from-v0121-to-v100).

### Included changes

- The collapsed navigation shows **H** within the icon rail, while expanded
  and mobile navigation retain **Helmo**. A bundled H favicon adds the same
  mark to the browser tab, with no external asset request.
- Roadmap separates lifecycle status, readiness, health and visibility, and
  presents the seven statuses with recorded concerns and remaining work.
  Project cost readings use exact full-project totals, including pages beyond
  the visible ticket list; missing usage remains distinct from a measured zero.
- Runtime records stalled-work episodes for unavailable seats, unmoved ready
  work, review reservations and self-triage. Resolved observations disappear;
  unreadable state remains unknown rather than looking healthy.
- Claim recovery preserves live executions, generation ownership and
  independent holds. Takeovers establish the new execution owner correctly;
  ended-claim repairs are bounded and literal, and missing-claim recovery
  shares the same liveness guard.
- A remote Work server exits when its IPC owner goes away. Browser and runtime
  integration checks use the supported test environment and explicit budgets.


- Runtime can hand a client's approved project start and each batch of their
  new research remarks to a configured research seat. Under the intake
  preparation opt-in, an installation that names `research_handoff_assignee`
  claims each from the product's signed `/api/project-start` and
  `/api/research-feedback` routes, files one identifiers-only assignment
  (the start names the version's `gitRef` and marks a test organization),
  and reports the ticket ref back, never filing twice. With no seat named,
  nothing changes.

- Work draws an open ticket labelled `cloud-run:<id>`, whose work a worker
  released while it runs in a cloud or other external session, under In motion
  with its run named, instead of as gated backlog. It returns to ordinary
  backlog when the label comes off at collection.

- Runtime's refinement commit executor commits the project's
  `library/schema.yaml` beside the directive when the claim carries it, and
  proves its blob and trees to the Worker. A claim may carry only that one
  file, with words matching their sha256; a pushed branch is reused only when
  both files match. Claims without files commit exactly as before.

- Runtime treats a Claude session ended by a signal (or reported by a wrapping
  shell as exit 143 or 137) before it wrote its JSON result as an interrupted
  failure under the retry cap, not an apparatus fault that blocks the loop: the
  session started and may already have done work.

- Opted-in refinement preparation now produces and verifies the voice-agent
  binding for one prepared meeting. The supervisor's existing intake poll runs
  it only with `refinement_preparation_enabled = true` and all five explicit
  paths plus the accepted immutable base commit configured; incomplete or
  malformed configuration refuses startup without echoing the fields, and an
  empty roster starts no adapter at all. Each meeting gets its own isolated
  worktree on that pinned base, commits only its two deterministic artifacts,
  publishes through the configured scanner-backed sync, and has the resulting
  provider configuration read back independently before a binding receipt is
  delivered. A fresh signed checkpoint precedes every external effect; a drain
  starts no new pass and lets the one in flight settle; a lost result response
  is redelivered rather than republished; and five refused results stop
  automatic retry for owned inspection. Installations that do not set the
  opt-in are unaffected.

- A worker that stopped cleanly still held its ticket's execution claim, so
  the work it had paused could not be picked up again by anyone. Runtime's
  `reconcile-ended-claim` now releases exactly that claim into a deliberate
  hold: it proves the worker is STOPped and dead, its launch completed and its
  detached session group is gone, and Work then retires the generation, writes
  the hold and corrects the ticket's continuation line in one transaction. The
  reservation, the recorded evidence and the STOP all survive it; a replacement
  claim, a concurrent ticket event, a workflow-bound claim or a hold already in
  place refuses the repair without writing. It never resumes a worker, and it
  is not the same repair as `reconcile-missing-claim`, which needs a live idle
  worker with no control hold and cannot be used on this strand.

- An owner repeating `status: in_progress` keeps its execution claim instead
  of retiring its own generation and stranding the ticket; handoff, release
  and a real owner change still retire the writer. Runtime's
  `inspect-missing-claim` / `reconcile-missing-claim` reopen a ticket stranded
  that way, refusing held, gated, workflow-bound, live, moved or changed state.

- Naming this installation's leader now needs an attended session or a human,
  as replacing or clearing one already did. A caller writing as a supervised
  worker could name the first leader of a store that had none; because the
  leader may also turn the self-triage rule off, two unattended loops could
  lift that second-eyes check installation-wide between them — one naming the
  other leader, the other lifting the rule. Naming the leader is itself the
  exemption, so it is held to the same bar.

- Naming a leader or turning the self-triage rule off now leaves a record and
  shows on the dashboard. Both settings used to write only store metadata, so
  nothing could say who removed a second-eyes check, or when; each change is
  now an event carrying the actor, the instant and the old and new value, and
  hygiene reports `self_triage_off` and `leader_named` for as long as the state
  stands, naming the actor that set it. Neither finding can be acknowledged
  away — each clears by restoring the rule or clearing the leader. The
  documentation and the two refusal messages now claim only what the check
  verifies: the gates read the `kind` and session stamp the caller itself
  states, so they bind Helmo's ordinary code path rather than a boundary the
  store can enforce.

- Roadmap: a minted project, objective or bet id is always past the highest
  existing one, so an item written with an explicit id can no longer be
  overwritten by the next mint from a stale counter; a mint that would land on
  an existing id refuses.

- An installation can name a leader agent and can turn the self-triage rule
  off; both are unset by default, so behavior is unchanged. Work's
  `helmo-cli leader --actor-name A` exempts that agent's own filings from
  self-triage, and `helmo-cli self-triage --off` lifts the rule for every
  filer. Roadmap's `ROADMAP_LEADER`, honoured only when it names the server's
  own pinned actor, lets the leader judge its own shaping and move projects
  past the go gates; Planned stays `roadmap_set_ship_next`-only.
- Runtime can bill a Claude loop to the Claude API instead of a subscription:
  an opt-in metered provider names an `api_key_helper` and positive
  `max_budget_usd`, `max_turns` and `timeout_seconds`. The session selects its
  key only through that helper, never falls back to a subscription login, is
  killed at its deadline, and is not parked or ranked by subscription bars.
  An optional `allocation_file` adds durable, fsynced pre-launch reservations
  that survive restarts. Rosters without such a provider are unchanged.
- Work can bound autonomous work by a roadmap's Ship Next (its Planned and
  Active projects). Off by default; `helmo-cli delivery-scope --roadmap-db
  /abs/roadmap.db` turns it on. Supervised workers then claim, resume, wake
  on and see as ready only tickets in those projects, and a held claim whose
  project leaves is put down at the next launch, still reserved. An unreadable
  roadmap admits nothing. Attended sessions and humans are unscoped and only
  they can turn it off. Support work (a parent-linked subtask, or a ticket
  in-flight work comes to wait on) inherits the served ticket's project, a
  project entering Ship Next or a ticket tagged into one wakes the seat, and
  `create` takes `--project`. Runtime files a halted worker's escalation as a
  subtask of the ticket it stopped on, and files intake assignments under the
  live Ship Next.

- Overview adds Roadmap now: visible Active, Planned and Proposed counts,
  recorded At risk and Off track initiatives with their reasons and record
  links, and an explicit count of initiatives whose health is not recorded.
  Hidden initiatives are excluded; missing health never implies healthy.

- Runtime can recover one exact diagnosed failure through the supervisor without
  clearing independent STOP, HOLD, PACE, LIMIT or structured block controls.
  Recovery requests expire, bind the observed failure and worker, and are
  consumed once under the shared BLOCKED writer lock.

- Browser checks can run against a managed browser session supplied by the
  session owner. Work validates the loopback capability and connects with a
  bounded timeout; an invalid endpoint or a failed connection reports a
  sanitized error and never launches a local browser instead.

Commit coverage (v0.12.1 through the release source; metadata cut excluded):
`0b6dc71`, `f687c4e`, `7a1c432`, `0236f77`, `36f9bc1`, `591a8fd`,
`9bc92c1`, `68f2c7d`, `b8ea500`, `2ebdff2`, `22098b7`, `e4753be`,
`b67c189`, `0cd966c`, `34b8bff`, `830b9f9`, `e5943f2`, `49912e2`,
`03161d3`, `e31f187`, `8c7711f`, `5f4e1ff`, `08d542c`, `f0c63f0`,
`edc7122`, `879dd7a`, `1c5cf11`, `a46563f`, `3292b8d`, `06f3fb5`,
`d18f7d5`, `c78f3b8`, `d85a8df`, `eb1ee1a`, `d6d6a6e`, `15441d1`,
`58731c7`, `a487af1`, `c9435cb`, `2aa4ca6`, `6b5a724`, `ef762ad`,
`5b5663a`, `4602625`, `381c13c`, `2d2f27a`, `5a43c24`, `6b5bc94`,
`1f13279`, `61da723`, `7d48c2c`, `c68ded3`, `c6eceba`, `f7de8a5`,
`9288a7b`, `0de1842`, `37ae3c9`, `1f5cff6`, `a4f9c05`, `8fa8d29`,
`3d700a3`, `76ef65a`, `9492662`, `6aa139b`, `f751cc8`, `fe3ffd8`,
`53c2ac5`, `c68b649`, `7fdfe54`, `1272837`, `5b3da6c`, `b29e28f`,
`78e778f`, `6e9b73f`, `19c7650`, `7c9c92c`, `f21fd55`, `d9029ea`,
`45f2af2`, `0eb6230`, `468dc3f`, `dd05723`, `f482396`, `85eba5a`,
`efc42df`, `28359b5`, `3efd825`, `a1159d8`, `c80711f`.

## v0.12.1 — 2026-10-13

- Attended work now belongs to its ticket rather than parking the whole seat.
  Work binds execution claims to the server-established session and generation,
  so another session using the same agent name cannot mutate that ticket.

- Work's event lookups are indexed on new, migrated, rebuilt and restored
  stores. Concurrent wake polling is covered against SQLite lock failures.

- Runtime delivers a staged intake result even when its source ticket closes
  first, with bounded refusal reporting and durable retry or abandonment
  provenance.

- Fleet drain now remains authoritative through session close-out, including
  count and blocked exits, idle and parked transitions, and grace-kill paths.

- Opted-in intake refinement can commit a drafted revision on its own branch
  without force or working-tree mutation. The path refuses mismatched objects,
  unsafe paths and invalid history, and bounds retries.

- The workspace root now owns the only supported dependency lock. The shipped
  graph resolves `@modelcontextprotocol/sdk` 1.31.0, `proxy-addr` 2.0.8,
  `source-map-js` 1.2.2 and `smol-toml` 1.9.0; stale package-level locks that
  described unsupported standalone installs are removed.

- Compatibility and rollback: this is a compatible patch to v0.12.0. No MCP
  tool, CLI flag, configuration key, service identity, default port or store
  schema is removed or narrowed. Rollback requires no data migration; intake
  revisions committed after the upgrade remain ordinary git history.

Commit coverage: `102e88c`, `78f88c6`, `996f4fc`, `8f3d46e`, `ad52e3e`,
`94016a7`, `763fdc8`, `adb66b3`, `4952cbf`, `03eb0b2`, `eeca0ad`, `ee4f678`.

## v0.12.0 — 2026-10-13

- An incident is a ticket, and its lifecycle now has a supported input.
  `helmo_record_incident` and `helmo work incident-record` record
  investigation, mitigation and verified resolution on the same `H-n`, with
  cause, containment, fix, recovery proof, recurrence proof, the
  acknowledgement of a human report, and the work still owned. The record
  refuses what it cannot stand behind: mitigation without containment,
  resolution without recovery proof. An incident opens onto a record whose
  every field reads Unknown rather than absent, so the guards and the view
  read a statement rather than a missing key.

- An incident now reaches the operator. Identification, every material change
  and verified resolution appear on his dashboard, derived from the incident's
  own events — recording is what notifies him, and `helmo_record_incident` and
  `helmo work incident-record` hand back the notice the call raised. A band
  above the Overview readings carries what is live, the Incidents page carries
  the board, and no ticket is withheld from the agents to raise either: a
  response is asked for separately, only when one is needed. Existing stores
  are unchanged; the notices are derived from already-recorded events.

- The separate Issues surface is withdrawn. The Issues navigation entry, the
  `/issues` page and the Overview Issues card published in v0.11.0 are
  removed, and nothing replaces them: tickets remain the work record.
  `/api/v1/issues` stays a versioned compatibility reader, every recorded
  `issue_observed` and `issue_disposed` event is retained and still replayed,
  and the `issues` reading on the Overview document is unchanged. Grooming and
  the hygiene checks behind it are untouched.

- History is a measured reading of what went wrong, at `/api/v1/history` and
  the shipped `/history` view. Day, week or month, whole team or one actor,
  with measured tokens, failed acceptance verdicts, explicitly recorded
  validation results and incident identifications kept apart rather than
  blended into a score. Each bucket carries raw counts, a rate only where a
  valid measured denominator exists, evidence refs, and its own source
  coverage. Missing input, a measured zero and a zero denominator read
  differently, and nothing is allocated across time it was not measured in.

- Validation results have an explicit writer, so History's test failures are
  recorded rather than assumed. `helmo_record_test_result` and `helmo work
  test-result-record` take one named suite, its failed and total counts, the
  actor, and a durable evidence ref; a blank suite or ref, a non-integer or
  negative count, and failed greater than total are all refused. A zero is a
  measured zero for that named run alone and claims nothing about suites or
  installations nobody recorded.

- A reader can ask what happened while they were away. `/api/v1/work?since=`
  an ISO instant adds a check-in reading to the Work document: the activity
  and results in that window, plus an account of a quiet one — finished, held,
  waiting, no continuation, or honestly unknown. Each stated cause is dated and
  labelled by whether it covers the window asked about, so a hold that began
  yesterday cannot explain a week of quiet. This is a reading only; no screen
  is shipped for it.

- Compatibility and rollback: this is a backward-compatible addition. Two MCP
  tools and two `helmo work` subcommands are added and none published before
  is removed or narrowed; no configuration key, service identity or default
  port changed; the store schema is unchanged, with `incident_recorded` and
  `test_result_recorded` appended as new values in the existing event-type
  column. What is removed is browser surface outside the versioned
  compatibility list — the Issues page, its navigation entry and its Overview
  card — while its API reader and records stay. The immediately preceding
  consolidated release remains supported: rolling back to it requires no data
  migration, because a version that does not select an event type ignores it.

## v0.11.0 — 2026-10-12

- Work now projects sourced issues and incidents from ticket events without
  inventing severity or status. The unified app exposes versioned issue and
  incident APIs, adds Issues and Incidents navigation and list views, and
  opens each incident as a source-linked detail reading. Overview carries the
  same issues snapshot as its fifth card. Existing stores are unchanged; the
  projections are read-only and derived from already-recorded events.

- Wake the owner when a withdrawn ask or a reported action reopens its ticket.
  Both move a ticket from `awaiting_human` back to open, but only a resume
  answer counted as a readiness edge, so an idle owner slept until its
  periodic resync. `return_withdrawn` and `acted` now wake it on the next poll.

- The spend-rate anomaly breaker compares a run's cost only with the last five
  iterations of the same loop on the same runtime. Cheap idle probes on another
  runtime no longer drag the baseline down and trip an ordinary session on a
  costlier one. Thresholds are unchanged.

- Compatibility and rollback: this is a backward-compatible addition. No MCP
  argument, CLI command, configuration key, service identity, default port or
  store schema changed. The immediately preceding consolidated release remains
  supported, and rollback to it requires no data migration.

## v0.10.0 — 2026-10-12

- The hourly and daily burn ceilings now measure spend over the time a session
  actually ran. Token-log entries carry `duration_ms`, and a rolling window
  counts only the overlapping fraction of a long session instead of assigning
  its whole cost to the instant it ended. Existing duration-less entries remain
  readable under their historical point-in-time semantics.

- Overview charts what the team did, over a day and over a week. **Team
  activity** draws three series — tokens reported, tickets completed, and new
  requests for Arthur — each as its own small chart over one shared time axis,
  because tokens are counted in hundreds of thousands and the other two in
  single figures, and one axis would draw two of them flat. Each series is
  scaled to its own peak, with its period total and that peak printed beside
  it, and the card says in words that heights compare along a row and never
  between rows. Buckets are cut on the server's clock, not the browser's: a day
  is twenty-four local hours and a week is seven local days, the newest of each
  still filling, and a daylight-saving day is carried at its real length of 23
  or 25 hours. Nothing is inferred. Tokens are counted when the figure was
  REPORTED rather than when the work ran — the record does not say when that
  was — so a metered correction nets out where it landed, and a bucket may be
  negative. A completion is counted once per ticket at the close that stands,
  and a request once at the instant it was issued, pending ones never recounted.
  A period before this installation was recording reads as unknown rather than
  as a run of zeroes. Every figure is reachable by hover, by keyboard and in a
  numbers table behind one disclosure, which also states each series' basis and
  coverage in full.

- Overview now answers "what will happen next without my intervention?" The
  new **What happens next** card names the work the team can draw on its own,
  the seat accountable for each piece, the first step that needs Arthur, and an
  estimated range of wall-clock hours before the queue runs out. The hours come
  from measured history and nothing else: elapsed claim-to-close time on
  comparable closed work, taken as the middle half of the last 90 days' samples
  so that one ticket claimed and left for three weeks cannot quietly extend the
  runway. Work that is held, gated, out of budget, waiting on Arthur, or owned
  by a seat that cannot draw it is excluded with its reason, and a recurring
  template is never counted — only the instances it has already spawned. When
  part of the queue cannot be measured the card says *at least* and calls the
  number a floor; when none of it can, it says so and names what is missing
  rather than drawing a zero. A range is an estimate, never a guarantee, and
  the whole basis for it sits behind one disclosure.

- Completing work now says what it produced. A `done` status was never an
  account of anything: the record said a ticket had ended, and the only way to
  learn what came out of it was to open the body and infer. So `update_ticket`
  takes a `completion_account` — a work category from a closed list of ten, and
  the outcome in one paragraph of up to 280 characters — and **closing ordinary
  work now requires one**. Helmo stamps the author from the writing actor and
  the time from the event, and refuses a caller that states either. Cancelling
  needs no account, a human's own answer resolving a ticket as done stays valid
  without one, and a truer sentence found later is accepted on a closed ticket
  as a correction the history keeps alongside the first. The ticket's own
  `type` is untouched and is never read as a category: `build` has no mapping,
  because whether a build was a feature, an improvement or a bug fix is a
  judgment only its author holds.

- Overview opens with what got done in the past 24 hours. A bounded card of six
  completed records: the author's own sentence, its category, the result it
  produced with the same reachability and copy behaviour as the Work record,
  and the review and delivery state in words. The window is fixed by the
  server and travels with the rows, so two readers agree what the day held and
  a card held over from a failed refresh labels the window it describes rather
  than being redrawn against a local clock. Nothing is inferred: a record whose
  author never said what it produced reads as an account that is MISSING, a
  review link is never promoted to a deliverable, and there is no total and no
  cross-ticket grouping — a build and its two reviews are three truthful
  records, not three claims that the feature shipped three times.

- The acceptance gate can now be asked by commit. Until now it answered one
  question — is this ticket's work accepted? — so anything holding a commit
  rather than a ticket id had to guess which tickets to ask. Crew's publication
  gate, the thing that keeps a commit still awaiting its verdict from riding out
  under someone else's push, guessed from three places: every live ticket, every
  ticket the outgoing commit messages name, and one step out along the dependency
  graph. Around forty-five reads on every push, and still blind to the case it
  was written for — a closed ticket holding an outstanding verdict that none of
  those commits name. `helmo-cli acceptance-holds --repo <name>` and
  `helmo_acceptance_holds` answer it directly now: every completion still pending
  or failed on those commits, the ticket holding each one, and a nonzero exit a
  release script can read the way it reads `acceptance-check`. Ticket status
  plays no part, which is the whole point of it. An empty answer means nothing
  on the record is holding those commits — never that they were reviewed.

- The same gate can now be asked who has CLEARED a commit, not only what is
  still holding it. The hold read answers with completions still pending or
  failed, so an accepted review and a commit nobody ever offered come back
  identically empty — and a publication gate reading that silence as "nothing
  is holding this" left four commits publishable to a public remote by any
  push for seven minutes, from one reviewer's PASS resolving the only
  completion naming them until the second review was first filed. The pass is
  what opened the gate, and nothing rode out through it.
  `helmo-cli acceptance-coverage --refs '[...]'` and
  `helmo_acceptance_coverage` state the facts instead: per commit, the tickets
  whose current offer names it, that offer's state, each reviewer's own
  standing verdict, the tickets that named it only in a superseded offer, and
  an empty list when nobody has offered it at all. It never judges whether the
  review was enough — how many reviews a destination requires is the caller's
  policy, and the record deliberately does not answer it.

- Team now says what each member is configured to carry into a session, and what
  its sessions have spent. A row gives the seat, a composition bar over its
  configured context and the period's tokens and notional dollars; opening one
  gives every configured file with its size and its own cap, a bounded reading of
  any of them, and the usage broken down by model and by day. Three things it
  deliberately will not do: count a seat's memory corpus as startup context, when
  it is read a file at a time and runs to hundreds of files; show a whole-session
  cap, because none is configured and a model's context window is not one; or let
  the dollar figures read as money, because they are an API-rate equivalent on a
  flat plan and the roster's own notional prices. What nobody can measure — the
  CLI's own system prompt, the tool schemas, the iteration prompt — is named
  rather than left to read as zero. A new roster key, `memory_dir`, is how a seat
  names its corpus; a seat without one says so rather than reporting an empty
  one.

- A file Team cannot safely read is now named rather than read. The inventory
  reaches files no roster entry names — whatever `CLAUDE.md` or `AGENTS.md` sits
  in a seat's working tree — so the reading had to stop trusting them. A fifo
  with one of those names used to hold every page of the app, not just Team,
  until the process was killed; a symbolic link used to put whatever it pointed
  at on the page. Both are now reported as what they are. So is a file too large
  to read, and a file whose text is shaped so that counting its tokens would
  stall the page for everyone — the tokenizer's cost turns out to follow how its
  own splitting cuts a file up, not how big the file is, so a size limit alone
  would not have been one, and the guard asks the tokenizer for that splitting
  rather than estimating it. In each case the page says the file
  is there and why it has no count, which is the one thing it must not get wrong:
  an unreadable file is never a zero folded into a total. And a member named
  after one of JavaScript's built-in property names is no longer a member.

- Team now reads one file once, however many members carry it. The shared
  instruction file at the top of this installation's agent tree is on every
  seat's list, and the page was counting it again for each of them — ten times a
  request, for the same ten thousand characters. It is counted once now. The
  whole page also has a ceiling on how much counting one request may do, not
  just a ceiling per file: the page is a tenth of it today, but a member's
  working tree is a place other things write, and enough awkward files across
  enough members used to be able to hold the page — and the rest of the
  dashboard with it — for fifteen seconds at a time. Past that ceiling a file is
  named, with its size and the reason, the same way an unreadable one is.

- Red now outranks amber. The four status colours all came out the same weight:
  their fills measured 1.10, 1.12, 1.12 and 1.14 against a white page, a three
  percent spread, so a failed review carried no more weight than something merely
  waiting for you and the word was the only thing telling them apart. Failure's
  fill now stands off the page further than any other role's — in both themes,
  at the same hue, still dusty rather than alarming — and the ink on it is the
  darkest of the four. The other three roles are untouched. A blocked loop stays
  amber, which was questioned and is now settled: the states that take no colour
  are the deliberate ones, and a blocked loop has downed tools and will not
  restart on its own.

- A row's title gets the column, and a view's groups line up. The reference and
  its copy control came first in the record column and took the width before
  the title had any: in a 640 pixel window the title of a record was left about
  100 of 256 pixels, wrapped to four lines, and stood its collapsed row 123
  pixels tall. The title now leads and claims the column, with the reference
  beside it where there is room for both and under it where there is not; the
  columns after it declare what the record actually asks them to carry instead
  of a round number, which gives the title the difference. On the live record
  that is a third to two fifths off a row in the groups being watched — 243
  pixels to 151 in a 640 window, 223 to 151 — and the same again on Roadmap.

  And each group sized its own table from its own content, so equivalent columns
  started in different places in different groups of one view and there was no
  straight edge to scan down. The columns are laid out fixed now, so every group
  of a view agrees, and nothing may be wider than the column holding it. That
  also makes the fold measurable on a fixture: where it falls had been a
  property of which records happened to be in a group, which is how the live
  Blocked group's state was still cut in half at 390 while the verification
  passed.

- A phone reads a row's state again. Work and Roadmap are wider than a 390
  pixel window and scroll sideways by design, but the first column's floor put
  the fold through the State badge, so every table in both areas showed a
  state cut in half — "In moti" — with the priority, owner and last movement
  off the edge behind it. The floor is now the widest one that keeps a row's
  work and its state on screen together, and the browser verification measures
  where that fold falls at 390 instead of trusting the page's own overflow,
  which is zero whether the state is whole or halved.

- `release status` no longer calls a restarted fleet a down one. The service
  manager restarts the supervisor on its own, and the replacement comes back on
  the same release under a new pid; nothing reconciled the activation receipt
  when it did, so status read the old pid as dead and printed the one piece of
  advice that would have made things worse — roll back, then activate, off a
  release that was running correctly. A supervisor starting outside an
  activation now re-attests its own evidence, and only when the code it loaded
  is the selected release's own; where no supervisor has, status asks the live
  marker and says which pid restarted and what build it loaded. Recovery
  instructions are printed where something needs recovering, not under a
  healthy deployment.

- Give state a colour, in four meanings and no more. Work in motion and a
  project with the go-ahead read slate blue; a release review that accepted the
  work and a shipped project that settled read sage green; anything that needs
  you — a request, a blocked loop, a usage warning, a stale handoff, a closed
  ticket with nothing to show — reads ochre amber; a refused review, a wedged
  or crashed loop, a page that cannot be read at all reads dusty red. They are
  deliberately desaturated: the interface stays quiet so that the few things
  carrying a colour are the ones worth looking at. Ordinary queued work and
  anything deliberately held — a capacity hold, a dependency wait, a date gate,
  a parked project, a stopped loop, and the long tail of done tickets — stay
  exactly the chrome they were, because a backlog that looks like an incident
  is the same as no signal at all. Every colour sits beside words that say the
  same thing, so nothing depends on seeing it.

- Read Work and Roadmap as compact tables instead of walls of cards. Every
  group is a standard Data Table whose rows say what the work is, what state
  it is in, who owns the next step, when it last moved, and anything that
  should reach you before you open it. Expanding a row gives the record's own
  opening — a verbatim excerpt, bounded, never a generated summary — and the
  way into the complete record, which opens in a panel beside the table: the
  full description, what stands in front of the work, the last recorded
  progress, what it produced, its dependencies and its history, with the
  recorded token and usage figures at the foot where an estimate belongs. A
  sentence-length reason, like why something is on hold, is in that record
  rather than in the row. Several of these tables now fit in a window that
  used to hold three cards. Decisions, actions and sittings keep their own
  cards above the tables, with their controls and their complete text
  unchanged, and a bookmarked reference to one still reaches that card
  directly.

- Show the result a ticket actually produced, whatever it is. A closed row used
  to decide what the work produced from how the ref was *spelled* — every URL
  was the result, every commit and file was review evidence — which described
  2,153 closed tickets on the personal estate and 525 on Good Plumb as having
  produced nothing, when what they produced was a commit or a file. An evidence
  item now records its purpose (`role`: `result`, `supporting` or `review`,
  independent of `kind`), and the row reads that: a commit or a file is as
  prominent as a URL, several results are shown as several results with the
  latest carrying the action, a supporting link no longer competes with the
  result, and a result this device cannot reach stays the result — shown as not
  reachable from here, with its ref copyable — instead of vanishing. Nothing is
  back-filled: an item written before the field keeps exactly its old rendering
  and says the purpose was never recorded.

- Give every Helmo page one navigation: a shadcn/ui sidebar that hides
  completely — no icon rail, no reserved gutter — behind a trigger sharing one
  compact header row with the view's title and a new upper-right control that
  opens the current page, filters and all, in a window of its own. The
  horizontal strip each page used to draw for itself is gone. Work, Roadmap,
  Runtime and the app page render exactly as before inside it; the shell
  adopts their markup rather than replacing it, so every control, disclosure
  and refresh they already had goes on working. Only the chrome is migrated:
  what is inside each product is still its own hand-written HTML.
- Wrap the Runtime view's build and usage lines, so an unstamped build printing
  its own directory can no longer lay the page out wider than a phone's
  viewport.
- Recover scoped-seat trace attribution after a loop driver dies by holding
  replacement work until its orphaned session exits, then finishing the dead
  launch's measured ticket window from its durable pre-launch cursor.
- Return a ticket to its seat's queue when an answer resolves a question on a
  ticket that also carried a sitting marker: the answer is the operator
  interaction that marker asked for, so it no longer stays withheld from every
  agent until someone clears the marker by hand. A sitting marked after the
  answer, and a current release handoff's own sitting, are left in place.
- Say in the return-to-human tool itself that a tool refusing a resource proves
  only that tool's scope, so supported contribution and maintenance routes are
  finished before the concrete remainder reaches a person.
- Refuse a return to the human when the identical ask was already answered by
  a human on a connected ticket — a parent, source or related dep, or one cited
  by id in the ask — and hand that answer back instead. Every field is compared
  byte for byte, with no case, Unicode or whitespace folding, so a changed
  condition, a new resource, extra words or a partial overlap all still reach
  the human. Relayed answers and qualified cross-installation references count
  for nothing.
- Add `rev reload <loop|role> [--worker]`, which respawns one worker on the
  current roster after its in-flight iteration, with no fleet drain. It never
  clears STOP/HOLD/BLOCKED: a halt present when the loop exits keeps it down.
- Route pool work by a per-ticket `lane`: a worker configured with `lane = "x"`
  claims only tickets carrying that lane on its next poll, with no roster edit
  or restart, and a lane no live worker serves holds its work visibly
  (`unserved_lanes`) instead of falling to the general worker. Work exposes the
  field on create/update/list and `launch-claim --lane`; existing stores gain
  the column by migration and resume their held claims unchanged.
- Wake a lane worker when an open ticket is moved into its lane. A lane change
  was not a readiness edge, so the worker slept until its periodic resync; it
  now wakes on the next poll, and moving a ticket back to the general pool
  wakes the general worker instead.
- Wake a worker that keeps its claim and goes idle when someone else writes on
  that claim — a note, an acceptance verdict, an answer or a reported action.
  Held work is never ready, and a claim kept waiting on review has no blocker
  to close, so nothing could wake it: a reviewer's PASS and a coordinator's
  note landed on such a claim and the worker slept through both until someone
  reloaded it by hand. The holder's own writes, links and spend stay quiet, so
  a pass cannot wake itself; notes on open tickets stay inert as before; and
  gates, holds and blockers still decide what the holder may resume.
- Charge a pool worker's metered session to the ticket it was launched on. Rev
  charged every session to the actor's most-touched ticket, so a worker that
  filed a residual and wrote a few notes on it billed the residual instead of
  the claimed work. When the iteration holds a claim, fresh or resumed, that
  ticket now carries the session and the note names the others; free-roaming
  loops keep the most-touched rule.

#### Commit coverage

Every commit in this release is represented above. This manifest makes that
claim auditable without relying on ticket-title conventions:

+- `28d73a5`, `c42fdd4`, `e9cd7eb`, `bb73b89`, `4bfe208`, `319e215`, `7932421`, `7bc6122`, `d1fd7ee`, `f6e2a5b`
- `bcddad4`, `80e2d9c`, `9c02ac2`, `932f712`, `c2b6eb8`, `08120ab`, `cb46ad3`, `a4cb21d`, `7b46d5a`, `3019cb0`
- `ab474e1`, `ba4d798`, `1592f84`, `cca94a5`, `690410d`, `0175167`, `7afb98d`, `435bb1e`, `3c0107f`, `731dde3`
- `09f3736`, `e01e6f8`, `0e979ac`, `350b732`, `026721b`, `cbf7f0b`, `c853fcc`, `6d856fe`, `b15747f`, `d4c7e94`
- `09ad0b1`, `ca1688e`, `93e15a9`, `09b509e`, `218e5fc`, `76f395d`, `1b49fd0`, `b77f172`, `29fbff1`, `4166b19`
- `9177e4b`, `128f50b`, `c9a708c`, `9c750a2`, `f020374`, `3593092`, `049fb56`, `aa82d10`, `ec9aca6`, `054d36f`
- `f5c9356`, `6af31aa`, `c24df7f`, `293a786`, `5ca3127`, `cdfea09`, `81dee1c`, `8d2c413`, `63ca25d`, `a6cdbdb`
- `1864d5b`, `85c39c0`, `f59e8b1`, `127d917`, `1c0bede`, `cf98dc6`, `7310337`, `90b11a7`, `b899fc5`, `143228d`
- `fd032d5`, `2382f45`, `3ae0976`, `c804345`, `a9c1bcd`, `788d828`, `49543ea`, `b513170`, `e08cf83`, `f1b4d95`
- `b1cabfe`, `004f892`, `1044879`, `781b36e`, `cd7da81`, `c951ddf`, `c3af0e7`, `0f042fd`, `467ad55`, `bcefad8`
- `1f97da2`, `60d1444`, `9c54578`, `5d644e6`, `2325712`, `cc02d06`, `f00e72c`, `75fe26b`, `71462ef`, `ba51ce7`
- `a4d3859`, `6bb379c`, `72994e7`

## v0.9.4 — 2026-10-05

- Keep session traces available for large real ticket histories by transporting
  only the Work identity, ownership, blockers and launch-link metadata they
  consume, with a bounded content-safe refusal instead of silent truncation.
- Bind every supervised Runtime iteration to a durable content-off launch
  record, including the provider session identifier when the provider emits
  one, timing, outcome, measured usage and cost. The same launch identifier is
  carried by Work events so later diagnostics can join without time or seat
  heuristics; missing provider identity remains explicitly unsupported.
- Preserve the requesting actor through an autonomous fleet redeploy so its
  landing note reaches the ticket that asked for the restart, and keep ordinary
  scoped-seat claims usable across traced iterations while retaining generation
  fencing for preclaimed pool work.

## v0.9.3 — 2026-10-05

- Keep Runtime operating through transient usage-service failures by retaining
  the last good reading until it ages out, honoring the configured Claude
  allowance, isolating tests from the live usage endpoint, and waiting for a
  host-load safety stop to finish instead of abandoning its recovery.
- Preserve active Work claims when records are rebuilt, keep scoped wakeups
  attached to the active workflow, and close admission and invalidation gaps
  so a finishing workflow cannot admit or retain unauthorized follow-up work.
- Compatible reliability correction: no store migration, MCP argument change,
  CLI command or flag change, installation binding change, service change,
  port change or configuration change. Consumers adopt this tag through their
  existing installation and release workflow; publication does not upgrade an
  installation.

## v0.9.2 — 2026-10-03

- Route repeated passes with no progress to team coordination. Claiming and
  releasing the same work no longer counts as progress, and unchanged work
  already routed for coordination does not keep waking the same seat. A
  meaningful ticket or dependency change makes that work eligible again.
- Retry a failed coordination write before recording the no-progress threshold
  or suppressing the ticket, so a transient failure cannot strand work without
  a coordination record.
- Include dependency links in Work's CLI ticket output, matching the MCP
  projection used to detect changed work. Clarify that human returns are for
  decisions only the human can supply; team-owned method and routing problems
  belong with the team.
- Compatible correction: no store migration, MCP argument change, CLI command
  or flag change, installation binding change, service change, port change or
  configuration change. Consumers adopt this tag through their existing
  installation and release workflow; publication does not upgrade an
  installation.

## v0.9.1 — 2026-10-03

- Restore the established Work, Roadmap and Runtime views inside the unified
  app, including decision/action controls, evidence, history, prioritization
  and live refresh. Keep common navigation and the consolidated backend.
  `/` preserves Work bookmarks; the summary is available at `/overview`.
  Mobile navigation keeps all five links visible, and Runtime names its
  horizontally scrollable columns.
- Keep the versioned Overview API record projection compatible while the
  summary page links to the full Work view. No store migration, installation
  binding change, service change or configuration change is required.

## v0.9.0 — 2026-10-03

- **Agent sessions are bound to one installation deed.** `HELMO_BINDING` plus
  `HELMO_REQUIRE_BINDING=1` carries one name, both stores, the selected release
  and Runtime control identity through the front command, compatibility
  aliases, MCP, app/view, service launcher, loop sessions and subprocesses.
  Missing, stale or foreign targets refuse before records or controls are
  touched; unbound single-install operator use remains compatible.
  Release upgrade and rollback maintain that deed's selected release, including
  repairing it when an interrupted upgrade is repeated. The public install docs
  state the same-user threat boundary and that pre-v0.9 clients are deed-blind.
- Runtime's Work link now follows the unified application's `/work` route and
  remains valid from the standalone compatibility view.

## v0.8.0 — 2026-10-03

- Route burn, capacity and anomaly safety stops to independent live-peer investigations, with restart-safe structured recovery, one restart per fresh peer disposition, and peer-owned recurrence instead of routine human permission prompts.

- **One five-area application.** `helmo serve` provides Overview, Work,
  Roadmap, Team, and Runtime from one listener, with versioned JSON APIs and
  configurable redirects for retired dashboard ports. Team exposes configured
  roster metadata and operator-owned profile links, never profile contents.
- **One installation key.** `HELMO_INSTALLATION` is the canonical identity for
  Work, Roadmap, and Runtime. Existing `HELMO_LABEL`, `ROADMAP_LABEL`, and
  `REV_LABEL` settings remain accepted during the documented two-release
  window, and conflicting values still refuse instead of choosing a target.

## v0.7.0 — 2026-10-02

- **One command: `helmo`.** Every area is reachable through one front command —
  `helmo work`, `helmo roadmap`, `helmo run`, `helmo team`, `helmo release`,
  `helmo service`, `helmo serve <area>` and `helmo mcp <area>`. It does no work
  of its own: it hands your command line to the entry point that always did
  that work, so output, exit codes and refusals are that entry point's own.
- **The old binary names still work, and say they are leaving.** `helmo-cli`,
  `helmo-mcp`, `roadmap-mcp` and `helmo-view` each print one line on stderr
  naming their replacement and the date they stop, with stdout untouched —
  `helmo-cli` still prints exactly one JSON object. `rev` is a permanent alias
  for `helmo run` and prints nothing. The dates are in the new
  [COMPATIBILITY.md](COMPATIBILITY.md), which also covers repointing an
  existing checkout's `node_modules/.bin` links.
- No port, launchd label, record identifier, MCP tool name or argument key
  moves, and neither store is migrated. Nothing a configuration file, a plist,
  a bookmark or a loaded tool schema names changes.

## v0.6.1 — 2026-10-02

- The stable Rev service launcher now reads the selected release manifest and
  starts Runtime from either the consolidated one-component layout or the
  historical three-component layout. A consolidated upgrade can therefore
  restart through the launcher instead of entering a launchd refusal loop.

## v0.6.0 — 2026-10-02

The three products become one: one repository, one version, one set of
documents, and one module for the mechanics all three were implementing
separately. No entry point, port, service label, MCP tool or record identifier
moves, and neither store is migrated.

- **One repository, four workspace packages** (H-2630). `helmo`,
  `helmo-roadmap` and `rev` are imported object-preserving into one tree as
  `packages/work`, `packages/roadmap` and `packages/runtime`, beside a new
  `packages/core`. Every commit, tag and recorded `repo@sha` from the three
  histories still resolves.

- **Installation identity, install and qualified references come from one
  module** (H-2636). `@helmo/core` replaces three near-copies whose precedence
  lists differed by one entry — the measured cause of an identity incident.
  Precedence selects the key when one is set; two accepted keys carrying
  distinct values refuse at startup rather than guessing.

- **An installation answers to a declared set of names** (H-2630). One function
  serves both `--installation` and the `<id>@<installation>` reference
  qualifier, and it accepts the resolved label, the `dev.helmo…` /
  `dev.roadmap…` a conventional home derives standing alone, and the home or
  store path. `VERSIONING.md` declares the set and its two-release window.
  45 references recorded in this estate are in the older spelling and resolve
  again; a qualifier naming a genuinely different installation still refuses
  before any store is opened.

- **One product version with a declared compatibility surface** (H-2630).
  Every package and every shipped protocol surface reports `0.6.0`, and
  `VERSIONING.md` names what a major, minor and patch change mean: MCP tool
  names and argument schemas, CLI subcommands and flags, the store schemas,
  configuration and environment keys, service labels and default ports.
  Everything else is internal.

- **A release selection names one component** (H-2630). `rev release upgrade`
  writes one `helmo` component and validates Work, Roadmap and Runtime
  artifacts under it against the same clean commit. The historical
  three-component layout stays readable, so an installation can still inspect
  and roll back across the consolidation boundary; a partial, extended or mixed
  manifest refuses rather than being guessed.

- **The runtime cannot import the work record's store** (H-2639). The monorepo
  makes that import available for the first time, so the boundary is asserted
  in the build rather than left to a reviewer's memory.

- **A root build refuses to write into a checkout an installation resolves
  through** (H-2630). `npm run build` writes only in a directory carrying the
  candidate marker, and never reads installation selections to assemble a
  denylist.

- **One of each product document** (H-2630). One `LICENSE`, `SECURITY.md`,
  `THIRD_PARTY_NOTICES.md`, `CHANGELOG.md`, `AGENTS.md` and `README.md` at the
  root, with `INSTALLATIONS.md`, `ENTRY-POINTS.md` and `ISOLATION-CHECKS.md` —
  written for Rev but true of the family — now the product's. Each area keeps
  its own `README.md` and `DEV.md`. One issue tracker serves all three.

- **One agent-led install** (H-2630). The three `AGENT-INSTALL.md` guides become
  one at the root: one clone, one `npm ci && npm run prepare:cold && npm run
  build && npm test`, then the areas the operator asked for turned on in order.
  The three guides each named their own clone URL and their own build, which no
  longer describes how this product is obtained; `scripts/build.test.mjs` now
  holds the install guide to the same one-at-the-root invariant as the licence.

## Work — published as `helmo`

### v0.5.0 — 2026-09-30

One Helmo installation is now distinguishable from another: in what it is
called, which store is its own, and which build is serving it. Alongside that,
what an agent can ask a human for splits into three kinds, so a request to go
and do something can no longer come back as permission to act.

#### Breaking changes

- `needs_human` takes the one line the sitting needs, not `true` (H-1761).
  Marking a ticket for a sitting now says what the human does and roughly what
  it costs them; that line is stored as `sitting`, returned on the ticket and in
  compact rows, and rendered on the dashboard as a card with a question's
  weight. `false` still clears the marker; a bare `true` is refused with the
  shape to send instead. `helmo update --needs-human` now takes a value, and
  `--no-needs-human` clears.

#### Running more than one installation

- An installation has a name, and every entry point says which one it is about
  (H-2472, H-2474). `HELMO_HOME` names the installation and `HELMO_DB` names its
  store — either alone determines the other, so nothing already deployed has
  anything new to set, and both set to disagree is refused before the store is
  opened. The name comes from `HELMO_LABEL`, or the supervisor's `REV_LABEL`, or
  is derived from the home. `helmo-cli` carries `installation` in every result
  and every refusal; the view, the remote surface and the MCP server print it at
  startup. `--installation <name|home|db>` ASSERTS that target on any command or
  entry point: it refuses before opening the store when the environment resolves
  a different one, and it cannot redirect — `HELMO_HOME`/`HELMO_DB` move the
  target, the flag says you meant it. The single-install experience is unchanged:
  no variables set at all still means `~/.helmo/helmo.db`, and no flag to pass.

- A store belongs to the installation that first wrote it under a name. An
  explicitly named installation claims `installation_name` in the store's `meta`
  table, atomically with its first event; a later write from a process resolving
  a different name is refused, naming both, with nothing written. Reads stay
  available and report the disagreement as `target: UNCLEAR` beside both names,
  because a store you cannot write is still a store you may need to look at.
  This is what catches a name INHERITED from elsewhere — a shell carrying one
  installation's `REV_LABEL` with the other's `HELMO_DB` — which no flag can
  catch, because nobody typed anything wrong. A derived-only installation claims
  no name, leaving existing single-store use exactly as it was.

- Every Helmo process answers for the code IT loaded, not for what is on disk
  (H-2490). Read off the artifact, that answer is wrong the moment anyone
  rebuilds: on 2026-09-30 the stamp beside `dist/store.js` was eight minutes
  younger than the dashboard loading it. Each process takes one snapshot of its
  own code directory at startup and compares it per report against that
  directory read fresh, so `STALE`, `UNSTAMPED` and `UNVERIFIABLE` are answers,
  and the artifact's newer commit appears only as the thing nobody is executing.
  What is compared is a digest of the JavaScript, not a commit: a dirty tree's
  commit did not produce the artifact, and two rebuilds of one commit differ.
  The reading is on every startup line, in every CLI result and refusal, and in
  the dashboard footer, re-read per render because a view that stays up across a
  rebuild is exactly the process whose answer changes.

- An installation can be pinned to an immutable multi-product release set
  (H-2454). Set `INSTALLATION_RELEASE` to the selection's `ADOPTED.json`;
  resolution then verifies the Rev/Helmo/Roadmap commit set against the
  selection's `RELEASE.json` and that this process is running from the selected
  Helmo directory. A mixed set, or a fallback to some other checkout, refuses
  before the store is opened.

- A ticket reference can say which installation it came from, and one that
  names another is refused rather than resolved (H-2502). Ids are minted per
  installation, so `H-267` exists in every one of them and means a different
  record in each; a reference copied out of one store used to be answered, with
  confidence, by another's unrelated ticket. Write it `H-267@dev.helmo.b` —
  the qualifier takes the same `name|home|db` spellings as `--installation`,
  and asserts the same way: it can refuse a command, never redirect it. Every
  MCP tool and every `helmo-cli --ticket`/`--dep` accepts either form, and the
  check runs before the store is touched, so a refused write leaves the record
  alone. A BARE id keeps working everywhere and always will — within one
  installation it is unambiguous. MCP results and refusals now carry
  `installation` (the label) on the envelope beside `result`, so the ids and
  seat names an agent reads always arrive with whose they are, and
  `helmo_get_ticket` returns `ref`, the qualified spelling, alongside `id`.

- The README says where the checklist is (H-2517). Helmo's three entry points —
  `helmo-cli`, `helmo-mcp` and `helmo-view` — are each a path something in your
  setup names, and a running view or MCP server keeps the code it loaded until
  it restarts. The list of every path to review when you add an installation or
  change which release one runs, and of the surfaces that say what is actually
  running, is `ENTRY-POINTS.md` in the Rev repo; it covers the Helmo family
  standing without Rev as well. `ISOLATION-CHECKS.md` in the same repo is the
  reviewer's version: the isolation properties of a pair of installations, with
  the commands to re-derive each one against your own two.

#### Three kinds of request

- Recurring templates no longer appear as assigned work (H-440). They remain
  visible through template-specific reads, but an assignee query now returns
  only concrete tickets an agent can actually work.

- Workflow decisions are admitted through a trusted, scoped record (H-430).
  The writer identity comes from the Helmo runtime rather than caller input,
  and each decision is bound to one requirement and one subject manifest;
  revocation names the exact decision it replaces.

- A completed action can no longer read as permission (H-2521). An agent asking
  the human to DO something and an agent asking permission to act itself both
  arrived as a question and both came back through Ratify. An action now has its
  own path: it sits on the `awaiting_human` axis, because a pending request with
  the claim released is what that status means, and the one stored request
  column carries `kind`. A request without a kind reads as the decision it was,
  so no existing row is rewritten or reinterpreted, and `question` keeps its
  type and meaning for every external consumer. `requestAction` requires
  `why_human`: an asker who cannot say why their own hands will not serve owes a
  decision instead. `reportAction` takes what the human did and nothing else —
  no resolution, no chosen option — so by shape it can resume the work but can
  never close a ticket, grant anything, or stand in for the agent's own later
  verification. A sitting gains `sitting_with`, because "with [agent]" cannot be
  scraped out of a prose line.

- Each hero card on the dashboard says which kind it is (H-2530), in words
  beside a glyph and a hue, and offers only the control that matches its
  response. Decision needed keeps Ratify and its offered choices; Action for you
  gets "I've done it" and nothing that could read as approval; Needs a sitting
  names the agent to sit with and carries no control, because the response to a
  sitting happens in the sitting. They are drawn in ascending cost to the
  reader: a word, their hands, their diary. Reporting an action is a second
  route rather than a branch of answering, and it carries no words, so the
  stored report is written by the route. The split also fixes a row that could
  be counted in "awaits you" and drawn nowhere: anything with no readable
  request now gets a card saying so.

- Every choice a decision card offers can be answered from the card (H-2524).
  The dashboard's answer route accepts the previous `{ratify: true}` or one
  letter produced by the shared lettering, resolved against the currently stored
  options after the fingerprint check. Labels, free text, invented letters,
  mixed answers and resolution changes are not an input shape, so showing all
  the offered choices does not restore the broad write capability removed in
  H-1053.

- Both requests have doors (H-2534). `helmo_request_action` and `helmo-cli
  action` create an action request; `helmo_report_action` and `helmo-cli
  action-report` record a completion reported in conversation, without asking
  for a second click on the dashboard. Create and update expose `sitting_with`
  beside `needs_human`, and the decision door tells an asker whose question has
  no form-actionable recommendation to name a sitting and an agent instead. The
  cards landed before the doors deliberately: had a door come first, a pending
  action would have reached a renderer that drew nothing for it.

#### Records and accounting

- A field neither front door declares is refused instead of silently dropped
  (R-39 Q9, H-2421). The MCP surface was handed raw shapes, which the SDK wraps
  in a plain object that STRIPS an undeclared key, so `capacity_hold` on a
  create or a misspelled `projekt` returned a new ticket ID with the field
  quietly unset. `helmo-cli` had the mirror image: `flag()` returns undefined
  for a flag nobody declared, and undefined is what "not passed" looks like, so
  `create --project R-41` filed an untagged ticket and `update --assinee <name>`
  reserved nobody — both exiting 0. Both doors now refuse by name and write
  nothing, including on reads, where a filter that does not exist used to read
  as no filter at all. Every flag Rev, the daily sweep, `memo-drain`,
  `github-listen`, `publish` and the configuration gate pass is declared, and
  `--flag=value` remains the escape hatch for free text. Fields `helmo-cli`
  still has no flag for (H-2225) are now named in the refusal rather than
  dropped; go through the MCP server for those.

- A flag written bare is refused rather than read as absent (H-1783). `flag()`
  took a value to be the argv slot after the flag's name, so `--needs-human`
  with nothing after it returned undefined — indistinguishable from never
  passed. Rev wrote it that way: the marker never landed, the rest of the write
  did, and the failure looked exactly like success for a day. Both directions
  now refuse: a value-taking flag with no value, and a bare flag written
  `--takeover=true` that an `includes` check would ignore.

- A body can be edited without replacing the whole field, and a closed record
  stays closed (R-39 Q3/Q4, H-2439). `body_append` adds exact text;
  `body_patch` replaces one unique literal anchor and refuses a missing or
  repeated anchor before any event is written. Whole-field replacement remains
  for a caller deliberately rewriting the document. On a `done` or `cancelled`
  ticket, `updateTicket` accepts appended notes and evidence and refuses every
  other field without changing the record.

- A completion carries every qualifying verdict, and a FAIL stays failed
  (H-2432). The governing verdict was selected with `.at(-1)`, so the last write
  won: on one ticket a PASS landed 557 ms after a FAIL and the release path saw
  only the PASS — safety was a property of who typed second. Within a completion
  a reviewer's latest verdict now replaces their own earlier one and nobody
  else's, the strictest standing verdict governs, and a FAIL is cleared only by
  a new completion. Reviewers who disagree report as `contested` and read as
  "acceptance contested": neither ships, but agreement and disagreement are not
  the same fact. `verdict` still names the verdict that governs, so readers
  written before the set keep working; `verdicts[]` is new. Replayed over two
  live stores the new rule reports zero state changes.

- `helmo-cli verdicts --since-seq N [--actor A] [--workstream W]` — a read-only
  replay of acceptance verdicts from a cursor, returning `max_seq` from the same
  read (H-1830). It is `answers` for the other write that lets work through
  unread: a verdict is recorded in the reviewer's name by a caller-supplied
  actor on a store file the user can write, so a daily sweep can show every one
  back to the reviewer it names without opening `helmo.db` itself. A verdict
  whose ticket row has been deleted is still reported, with an empty workstream.
  `--actor` takes a reviewer's name; an identity JSON is refused.

- A budget of zero is the explicit uncapped sentinel (H-267). Measured spend is
  still disclosed, `remaining_usd` is null because there is no finite remainder
  to report, and pressure checks leave runnable work runnable. A positive budget
  keeps its finite arithmetic and its exhaustion guidance.

- A live spend anomaly can be acknowledged at a figure (H-1715). A ticket that
  is genuinely expensive and genuinely blocked tripped the check at every sweep,
  and the only way to say "this is accounted for" was a note the check cannot
  read — so agents wrote the same note again each pass, and each re-reading was
  itself metered onto the ticket. Spend is the one check that can safely be
  disposed on live work, because it is a number that only grows: an
  acknowledgement records the figure it answered for, and the finding returns on
  its own once the ticket has cost half as much again.

- A return the human has already answered is refused (H-2126). One live session
  returned a question, had it answered 35 seconds later, then returned the
  byte-identical ask again: the dashboard drew a decision the human had just made, and
  the session was metered for it. `returnToHuman` now throws when the ask's
  fingerprint matches one already answered on that ticket, quoting the answer so
  the caller needs no second read to act on it. The check sits inside the write
  transaction, because the answer landing between a caller's read and its write
  is exactly the observed shape. It cannot wedge a ticket: a situation that
  accounts for the answer is a different fingerprint.

- A reservation is no longer flagged as silent while one of its blocking
  dependencies is live (H-1900). The blocker already explains why the ticket has
  not moved; if it closes and the reservation remains untouched, the finding
  returns automatically.

- A store schema for durable workflows — definitions and their revisions, runs,
  attempts, manifests, requirements, decisions, admissions and outcomes, with
  foreign keys enforced — plus the one store method that records a definition,
  which validates stage ids for presence, uniqueness, surrounding whitespace and
  unknown prerequisites, and refuses a cycle (H-429). No tool or CLI door
  reaches it, so no workflow can exist in any store yet; this is groundwork,
  named here because it is in the store.

#### Operator and harness surfaces

- A sitting the operator cannot reach yet is drawn as blocked work, not as work
  awaiting them (H-202). An open blocker, a future `not_before` or an active
  capacity hold now decides "Awaiting you" the same way it decides Ready: the
  ticket falls to Blocked naming its real prerequisite, out of the attention
  count, carrying `🪑 then a sitting` and the line it will need once the
  impediment clears. A question in `awaiting_human` is unaffected — answering it
  is how a block gets cleared. This also returns held sittings to the page at
  all: they were excluded from the operator queue for being held and from the
  agent sections for needing a human, and were drawn nowhere.

- Capacity-held work is no longer drawn as ready, or as awaiting you (H-2321).
  The dashboard derived Ready from blockers, schedules, sittings and date gates
  but never looked at a capacity hold, so held work sat under Ready while every
  agent queue correctly withheld it — and the gap read as a fleet ignoring its
  backlog. Only an unexpired bounded release lifts a hold; held work falls to
  Blocked carrying its reason.

- A closed row separates the product result from the review evidence (R-42 I5,
  H-2422). URL evidence is the product result, every other evidence kind is
  review evidence, and product acceptance is the release state. The first
  reachable result is the primary `View result` action; no URL says no product
  result is linked, rather than promoting a commit or a file into one. A
  localhost URL is about the machine serving Helmo and not the phone reading it,
  so it ships without a link and becomes one only when the page itself is on
  localhost: a remote reader is told the result is available on that machine
  instead of being sent to their own device's port.

- Every reference the dashboard draws has a copy control beside it (H-2428).
  Records are carried into agent conversations by their id, so one renderer
  draws them all and there is no second way to draw one — which is what makes
  the guarantee a property of the code rather than a habit. What reaches the
  clipboard comes off the data attribute, never the rendered text. Measured in
  Chromium against the real record: 445 references drawn, 445 with a working
  control, exact text, 44px target, no row toggled.

- A row's reference sits beside the control that opens it, not inside it
  (H-2447). The rows drew the reference, copy control and all, as the first
  thing inside a `<summary>` — an interactive element, so the button was a
  nested-interactive violation and a real defect: a screen reader could not
  reach the copy control separately from the disclosure, and a pointer gesture
  over the two was ambiguous between copying and opening. The rows now spell the
  disclosure out: the reference and a button carrying `aria-expanded` and
  `aria-controls` are siblings in the row head, and the body is a panel that
  button hides and shows. Disclosures inside a row body stay `<details>` —
  nothing in them is interactive.

- A long title is drawn as the handle its writer wrote (H-2476). Measured over
  400 real titles, none needed translating into a stored human summary: writers
  comply with the plain-terms contract. What they have is length — median 78
  characters, p90 112 — drawn at one weight, so scanning a queue meant reading a
  paragraph per row. Nearly half already carried a handle ahead of a colon or an
  em dash, and the page threw it away at paint. The title now splits there and
  draws the remainder quieter. Presentation only: no stored field, no title
  rewritten, and what renders is byte-identical to what is stored, so selection,
  find-in-page and a screen reader still get the whole title.

- `helmo-cli wake-check` answers from one snapshot instead of six separate
  reads (H-1895). Each read took its own WAL snapshot, so a handoff committing
  partway through was seen by some fields and not others: a wake was logged
  reporting `ready_count` 0, and the same window could return a `max_seq` past
  an event the ready set had not yet seen — which is a loop re-idling at a
  cursor beyond the handoff and sleeping through the wake. The output shape is
  unchanged. `Store.readyIds` is gone, replaced by `Store.wakeCheck`, which
  reads the ready set once and reports every field from it.

- A seat is woken when independent triage releases its work (H-2304). The first
  non-meter touch by another actor, or by a human or an orchestrator relaying
  one, is now a readiness edge: it releases self-triage for the filing or for
  its recurring template, while subsequent notes stay inert.

#### Reliability and tests

- The release floor is measured against the served document, not the source
  (H-202). The view's other tests read `src/view.ts` as a string, which answers
  "does the code say X" and cannot answer "does the document a browser receives
  hold X" — which is what all four floor axes are about. A new test spawns the
  view over a seeded store and checks the current record, the whole record and
  the embedded section: every fragment resolves to an id in the same document,
  every internal link goes to the one route the server has, every external one
  is absolute, an unknown section still 404s, no subresource is fetched at all,
  and byte and warm render budgets are written down rather than assumed.

- The floor is measured on a record as heavy as the deployed one, and in a
  browser (H-202). It shipped with a budget that could not fail: 300,000 bytes
  asserted over an 80-row seed of one-line tickets, while the record it was
  shipped against served 2,718,020. `src/floor.ts` now holds the numbers and the
  reading of one served document, so the test and the live checker cannot drift
  apart, and the fixture seeds 244 rows to the real record's shape — body
  lengths, an evidence tail reaching 118 items, 128-character paths — with the
  budget block refusing to measure until the fixture exceeds the real record in
  text, in bytes per row and in longest unbreakable run. The layout claim is
  laid out in Chromium rather than inspected as CSS.

- Browser checks run against a downloaded browser, never the installed desktop
  one (H-2401), so a check cannot reach a real profile or a real session.

- The shared record fixture carries an invented path rather than this machine's
  (H-2465). Its long-reference sample was a literal path into a client
  checkout — the one tracked file the private-information check failed on.
  Replaced with a synthetic path of the same 137 characters and the same
  slash-heavy shape, so every width and byte measurement taken against it is
  unchanged.

- Vulnerable transitive dependencies are patched (H-1535), including a later
  `ip-address` bump, so the candidate ships with no known advisories.

- The remote summon dispatch boundary is written down in `DEV.md`.

#### Not covered by this release

A reader deciding whether to take this version should know what it does not do.

- A **derived-only** installation — no `HELMO_LABEL`, no `REV_LABEL`, the name
  computed from its own home — claims no durable name, so nothing at the store
  level distinguishes it from another derived installation pointed at the same
  store. That is deliberate, so single-install use is untouched, but it means
  the store-level guard protects named installations only. If you run two, name
  them.

- The store claims its name from the **first explicitly named writer**, so a
  store with history from before this release carries no name until some named
  process writes to it — and whichever named process writes first claims it,
  whatever it is called. On an existing pair, write once from each installation
  under its intended name and check the claim landed before relying on the
  guard.

- What a process reports as RUNNING is a digest of the JavaScript it loaded, not
  a commit. It can tell you the code changed under a live process; it cannot
  tell you which commit a dirty-tree build came from, and it reports
  `UNSTAMPED`/`UNVERIFIABLE` rather than guessing.

- Changing which release an installation runs does not change a running process.
  A view or an MCP server keeps the code it loaded until it restarts; the
  surfaces above will say STALE, but restarting them is still yours to do.

- The durable workflow tables and their one store method have no door on any
  surface. Nothing can create, run or read a workflow through the MCP tools or
  the CLI in this release.

#### Commit coverage

Every commit after v0.4.0 and before this release record is represented above.
This manifest makes that claim auditable without relying on ticket-title
conventions:

- `77eb06e`, `b5d046c`, `e20caae`, `46a2bb6`, `ca1eccd`, `d844756`,
  `570cd80`, `2421546`, `d3328e4`, `b0a0247`
- `fadfe20`, `eb24daf`, `ef99982`, `09929fa`, `f73727a`, `6ca2373`,
  `5e449a8`, `4f86ba4`, `1211665`, `83b5686`
- `865afdc`, `5440bf0`, `c111bf5`, `f9331df`, `12f52a8`, `678ed98`,
  `956da74`, `cab1437`, `f9d19bb`, `ae88549`
- `4e6776b`, `25bcdc9`, `f1f2ef9`, `c1f96ff`, `1203d26`, `8a5b6a8`,
  `a70f560`, `53d5a3e`, `883c671`, `e7082bb`
- `ef42dd2`, `697e89b`, `656a04c`, `71ae82d`, `305ab03`, `7113b0b`,
  `864c62c`, `7d887ed`, `d1e7c0a`, `246460f`
- `3f9c61c`, `f8b5a1b`, `792f51a`

The three merge commits carry no changes of their own: `f73727a` brought in
`09929fa`, `5e449a8` brought in `6ca2373`, and `1211665` brought in `4f86ba4`.

### v0.4.0 — 2026-09-15

#### Breaking changes

- The standing notice is gone (H-1126). `helmo_set_notice` is no longer
  registered, and `helmo_list_tickets` no longer returns a `notice` field. The
  charter and the roadmap already say what the fleet should be shipping, and a
  hand-maintained copy of that on every queue read drifts and then contradicts.
- Workstream `goal` is retired (H-1186): steering carries numbers and names
  only. No tool input, CLI flag, response field, or dashboard section carries a
  goal; `helmo_set_workstream` refuses a write naming one for every actor kind,
  `workstream-set --goal` is gone, and `goal` is absent from the workstream rows
  and from `workstream_steering`. The list and get response shapes are pinned to
  an allowlist so a new string field fails the suite.
- Claiming work requires a loop session or an explicit human-sitting marker
  (H-1056). Agent actors without one can still file and update, but claiming —
  and creating a ticket already `in_progress` — is refused.
- `handoff_to: ""` clears the named receiver rather than always returning the
  ticket to the shared pool (H-1096). In a seated workstream the ticket routes
  to that stream's seat; only an unseated workstream sends it to the pool.
- The dashboard `/answer` route no longer accepts the free-text payload of a
  form that is no longer on any page (H-1053). It ratifies one thing — the
  question the feed actually drew — given the ticket and a fingerprint that
  `answerTicket` re-checks inside the write transaction.
- The older ticket feed is retired (H-1066). Its shared rendering moved to
  `presentation.ts`; the dashboard is the one reading surface.

The store keeps the `notice` and `goal` columns and their historical events, so
a store written before this release still replays exactly. Nothing reads them.

#### Work routing and accounting

- Hygiene can read the third accounting category (H-1166): `acct:direction`,
  `acct:security`, and `acct:estate` are a closed set of labels alongside a
  project tag and an `obj:OBJ-n` label. Work justified that way was previously
  permanent, unclearable noise in every `unaccounted_work` sweep.
- Cleared work routes to its stream's seat instead of stranding in the pool
  (H-1096).
- Tickets awaiting second eyes are surfaced as their own set (H-1069).
- Recurring templates are excluded from spend anomalies (H-1124): standing work
  has no spend of its own to be anomalous about.

#### Harness surfaces

- `wake-check` exposes ready edges (H-1098): `ready_ids` alongside
  `ready_count`, so a harness can see which work moved, not just how much.
- A newly-ready cursor query (H-1097): `newly_ready_count` and `newly_ready_ids`
  since a sequence number, for an identified caller.

#### Operator surfaces

- The dashboard is phone-first (H-1063).
- A decision is drawn before its context (H-1061), and the default record is
  bounded (H-1062): the closed tail is capped, and the progress line each card
  shows comes from one precomputed lookup rather than a full event scan per
  ticket.
- Awaiting sections share one reusable renderer (H-1064).
- Any store string can break, declared once at the root (H-1176): a question's
  situation carrying an absolute path laid out 386px wide in a 326px box and
  pushed a 390px viewport to 420px. `overflow-wrap: anywhere` moves to `:root`
  and the three per-selector copies go; the rule is asserted against the source,
  because the smoke only sees it while some live ticket happens to hold a long
  path.
- The README hero is re-shot (H-1189): the old capture still showed a WORKSTREAM
  STEERING strip quoting a goal. The alt text now describes what the image
  actually shows.

#### Reliability and tests

- Composed-Helmo contract coverage is restored (H-1086).
- View tests isolate their ports (H-1093), and demo seeding is single-process
  with correct session stamping (H-1272, H-1099).

#### Commit coverage

Every commit after v0.3.0 and before this release record is represented above.
This manifest makes that claim auditable without relying on ticket-title
conventions:

- `0150eb1`, `d98c933`, `ce83990`, `04f4a61`, `50ce79e`, `6f4bf98`,
  `cfc3fe0`, `2ed7213`, `a146e07`, `11200c9`
- `8179481`, `94d3249`, `a504902`, `7558025`, `4b68368`, `1d0a55c`,
  `eeea123`, `c67e903`, `8ca8a73`, `f6e063c`
- `7c16ac5`, `a8f1722`

### v0.3.0 — 2026-09-06

#### Work routing and stewardship

- Ready queues honor cross-workstream reservations, and released claims retain
  their assignee until explicitly returned to the pool (H-661, H-954).
- Workstreams can carry a seat; unassigned filings and recurring instances in a
  seated workstream are reserved to it at creation, and hygiene reports pools
  that no seat covers (H-1026).
- Agents cannot reclaim their own filings through metering events; relayed human
  decisions still release those filings for work (H-242, H-829).
- Tickets can carry date gates, explicit capacity holds, and expiring bounded
  releases without hiding or reprioritizing the underlying work (H-732).
- Live work sorts ahead of history, recurring templates cannot be completed,
  and stale unclaimed recurring instances no longer stop the schedule (H-669,
  H-851, H-618).
- Scheduler creation is atomic and produces unassigned instances, preventing
  duplicate or stranded recurring work (H-169, H-171).
- Seat checks identify the process that claimed work, while explicit actors
  retain the environment's seat stamp (H-558, H-687).
- An explicit assignee on a recurring template routes its instances; without
  one they take the workstream seat (H-1034).
- Work needing a sitting with the operator is typed as such: it stays open,
  is withheld from every agent ready queue, and is reported separately from
  questions waiting on an answer (H-1028).

#### Product and operator surfaces

- Product completion and independent acceptance are explicit, immutable-ref
  gates rather than implications of ticket status, including while a builder
  still holds the ticket (H-884, H-1006).
- The roadmap seam adds project tags, project filtering, and a provenance-bearing
  standing notice (H-172, H-413).
- A bounded JSON reading lets the estate shell compose Helmo without gaining a
  second write path; rows also expose the latest recorded progress (R-11 H-832,
  H-923).
- The dashboard adopts the estate design tokens and crew marks, including the
  shared status palette and checks that catch silent token drift (R-11 H-714,
  H-771).
- The board and evidence references fit a phone, answer choices no longer widen
  the viewport, and controls expose accessible labels (H-880, H-889, H-916,
  H-930).
- Recorded answers have a read-only CLI door, hygiene is available through MCP,
  and human-return prompts allow a recommendation without manufactured options
  (H-936, H-758, H-939).
- The feed marks recurring templates, so a reader can keep standing work out of
  the live queue as Helmo's own view does (H-1027).
- The vendored shadcn-derived design tokens carry their upstream MIT notice,
  and the package ships THIRD_PARTY_NOTICES.md (H-1007).

#### Reliability and record integrity

- Local and remote MCP entry points share one tool implementation; the remote
  endpoint authenticates every call and requires explicit actor identity
  (H-116).
- SQLite writers acquire their lock before reading, with contention tests that
  synchronize on the actual lock rather than elapsed time (H-134, H-681).
- Evidence references have one durable form, and spend accounting reports
  per-ticket self-reporting, clamps negative totals, and distinguishes motion
  from note-only updates (H-95, H-187, H-412).
- Dashboard answers require JSON, same-origin signals, and a per-boot nonce
  (H-145).
- Store recovery detects counters behind the table, reports orphan rows without
  taking down the dashboard, and provides a deliberately narrow, confirmed
  purge path for rows absent from the event log (H-448, H-463).
- The harness accounting queries take a session filter, so a metered loop
  session is not netted against desk work under the same actor name (H-878).

#### Commit coverage

Every commit after v0.2.0 and before this final release record is represented
above. This manifest makes that claim auditable without relying on ticket-title
conventions:

- `d613ab5`, `05a1202`, `6df5fba`, `04dbcbd`, `ae6a7e0`, `1081e46`,
  `1f1ceab`, `ad96582`, `fc3c5ca`, `ac7f5c2`
- `ad982be`, `dfc2732`, `42f7c0c`, `75b3304`, `c36aa46`, `cee38bb`,
  `9f87c66`, `4189270`, `b390d95`, `c62308c`
- `4c2b180`, `c2d862a`, `d516324`, `1fa6ae4`, `b53440e`, `edd8508`,
  `19d916d`, `420ee89`, `d7a8c4b`, `364d951`
- `6a9a6f8`, `303d0ef`, `f53ac8a`, `4d70f92`, `8ae5b66`, `087bb84`,
  `d84741c`, `3105aed`, `a275ed5`, `afa8c7c`
- `6ceb6bc`, `aa3d42b`, `081a9c2`, `31b2f15`, `6e590be`, `4ec3816`,
  `6ecc1e7`, `71f2bf4`, `fc41885`, `9279b00`
- `ff819f6`, `bff1ba4`, `e9e6513`, `073983c`, `ed02a37`

### v0.2.0 — 2026-08-06

- H-90: the dashboard learns to answer — the one write a human may make
- H-81: hygiene findings on closed tickets get a disposition surface
- H-71: reject mangled tool-call writes at the door
- H-61: silent_assignee — the seventh hygiene check, for reservations nobody will wake
- H-11 follow-up: npm run demo — the README screenshot's board, reproducible

## Roadmap — published as `helmo-roadmap`

This is Helmo Roadmap's first published set of release notes. It is scoped to
the independent-installations release and does not reconstruct what came before
it; earlier history is in the git log.

### v0.1.0 — 2026-09-30

The roadmap can be installed more than once under one account. Each installation
has a name that both entry points resolve and print, a store it alone writes, a
build identity read off the code actually loaded, and record references that say
which installation minted them and refuse one carried from another.

#### An installation has a name, and both entry points say which

- One resolver for both entry points (H-2472). `server.ts` and `view.ts` each
  read `ROADMAP_DB` on their own, so the only thing that said which roadmap you
  were talking to was a database path, and nothing printed it back.
  `ROADMAP_HOME` names the installation and `ROADMAP_DB` names its store; either
  alone determines the other, so every existing caller keeps working untouched,
  and no variables at all still means `~/.helmo-roadmap/roadmap.db`. Both set and
  disagreeing is refused before the store is opened, naming both candidates. The
  name is shared rather than invented here: `ROADMAP_LABEL`, then `HELMO_LABEL`,
  then the supervisor's `REV_LABEL`, then derived from the roadmap's own home —
  so one installation has one name, whichever of the three products you ask.

- Both entry points assert the installation they serve (H-2474). Each prints one
  installation line at startup — the MCP server on stderr, because stdout is the
  protocol channel — and `--installation <name|home|db>` on argv ASSERTS that
  target rather than choosing it. Neither surface has a flag parser of its own,
  so the assertion is read off argv directly and the check sits inside the
  resolver, where neither can resolve a target and forget to verify it. A value
  disagreeing with the environment refuses before the store is opened;
  `ROADMAP_HOME`/`ROADMAP_DB` remain the only things that move the target. The
  proof that the refusal comes first is a store file that does not appear.

- An installation can be pinned to an immutable multi-product release set
  (H-2454). Set `INSTALLATION_RELEASE` to the selection's `ADOPTED.json`;
  resolution then verifies the selected Rev/Helmo/Roadmap commit set and refuses
  code from another checkout.

- A store belongs to the installation that first wrote it under a name (H-2488).
  An explicitly named installation claims `installation_name` in the store's
  `meta` table, atomically with its first event; a later write from a process
  resolving a different name is refused, with nothing written. Reads stay
  available and report the disagreement as UNCLEAR beside both names. This is
  what catches a name INHERITED from elsewhere, which no flag can catch, because
  nothing was typed wrong. A derived-only installation claims no name, leaving
  existing single-store use exactly as it was.

#### References that say whose they are

- A cross-installation reference has one spelling, and the product accepts it
  back (H-2506). The roadmap advertised a qualified form of its own —
  `<label>:R-1`, a second idiom for the thing Helmo spells `R-1@<label>` — and
  advertised it only: handed back to the very installation that minted it, it
  answered "Project not found". So an agent that quoted the reference the
  product gave it was told the record did not exist, and fell back to the bare
  `R-1`, which resolves in whichever installation it happens to be talking to.
  The spelling is now Helmo's, and the inbound half is the load-bearing one:
  every `project_id`, `objective_id`, dep endpoint and charter item id is
  resolved through the reference rules before it reaches the store, so a
  reference carried from another installation refuses having read and written
  nothing, rather than landing on an unrelated record of the same name. A bare
  id keeps working: within one installation it is unambiguous. Every MCP result
  collects the ids it returned into `references`, pairing each with its
  qualified form.

#### What is running

- Every process answers for the code it loaded (H-2492). One reading is taken at
  startup and compared afresh on every report: a rebuild beneath a live process
  is `stale`, a source run or unreadable code is `unverifiable`, and the commit
  named is always the loaded one. `postbuild` writes the stamp beside the
  artifact. Every MCP result carries the installation and the build state.

- The dashboard footer says which installation it is and which build is drawing
  it. It said only the store path, which answers neither question; the startup
  line already said both, and nobody reading a dashboard has the startup line.
  It is read per render, so a view that stays up across a rebuild reports
  `stale` rather than the artifact's newer commit.

#### Documentation

- The README says how to pin an installation to a release set (H-2454), and
  points a multi-installation reader at `ENTRY-POINTS.md` in the Rev repo — the
  checklist of every path to review when you add an installation or change which
  release one runs (H-2517). `ISOLATION-CHECKS.md` in the same repo is the
  reviewer's version, with the commands to re-derive each isolation property
  against your own two installations.

#### Not covered by this release

- A derived-only installation — no `ROADMAP_LABEL`, no `HELMO_LABEL`, no
  `REV_LABEL` — claims no durable name, so nothing at the store level
  distinguishes it from another derived installation pointed at the same store.
  That is deliberate, so single-install use is untouched, but it means the
  store-level guard protects named installations only. If you run two, name them.

- The store claims its name from the first explicitly named writer, so a store
  with history from before this release carries no name until some named process
  writes to it — and whichever named process writes first claims it, whatever it
  is called. On an existing pair, write once from each installation under its
  intended name and check the claim landed before relying on the guard.

- What a process reports as running is a reading of the code it loaded, not a
  guarantee about which commit produced it: a dirty-tree build is reported as
  what it is.

- A release change is taken at the next start. Restarting the MCP server or the
  view is still a deliberate act.

- The roadmap has no browser in its toolchain. Its shared presentation controls
  assert their shape here and lean on Helmo's repo for the rendered behaviour.

#### Commit coverage

Every commit in this release is represented above. This manifest makes that
claim auditable without relying on ticket-title conventions:

- `b20a070`, `487a7f4`, `931e474`, `739dd29`, `c201e42`, `92e62cd`,
  `91ba2d4`, `9af13c4`, `f04d504`, `f68d3cf`, `a5a508d`

## Runtime — published as `rev`

These notes start at v0.1.0, the independent-installations release. They do
not reconstruct what came before it; earlier history is in the git log.

### v0.2.0 — 2026-10-01

A loop no longer spends a session the work record would refuse, and the pinned
service path from v0.1.0 is safe to use: a pinned supervisor is recognised as
running, and installing the service over an in-flight one waits rather than
races.

- Before a loop spends a session, Rev asks Helmo whether the seat may launch
  at all, so a ticket bound to a workflow attempt is started only once its
  requirements have passed and the admission is recorded in the same
  transaction as the check. A refusal costs no session, is reported in the
  loop's log, and is asked again after a restart rather than bypassed by one.
  An explicit refusal holds a launch back. If admission is unavailable or
  corrupt, workflow-bound work also fails closed while ordinary tickets keep
  their prior launch behaviour (H-2561, H-472).
- Pinned services now report their launcher-backed supervisor as live while
  retaining exact command identity for loop drivers; status no longer mistakes
  the real supervisor for a stale marker and risks starting a duplicate
  (H-2560).
- On macOS, service installation waits for the previous launchd job to release
  its label before bootstrapping the replacement. If bootstrap fails, it
  restores the previous definition and running job (H-2560).
- Removal never pairs a Helmo home whose own name is already a conventional
  roadmap home: the bounds for `.rev-roadmap-b` no longer claim
  `.helmo-roadmap-b`, which belongs to the roadmap `-b` installation (H-2553).

### v0.1.0 — 2026-09-30

Two Rev installations can now run under one login without reaching into each
other: each has a name, a service identity bound to its own home, a store it
alone writes, and commands that say which one they are about and refuse to act
on the other. A pinned installation also gains the two verbs it was missing —
changing which release it runs, and going back.

#### An installation has an identity

- An installation's service identity is its resolved home, not a basename
  (H-2452). The launchd label is also the plist filename and the
  bootout/kickstart address, so it is the one name two installations under a
  single account cannot share — and it used to be derived from the home's
  basename, which left `/tmp/customer-a/.rev` and `/tmp/customer-b/.rev` both
  answering to the same label. Redirecting `HOME` does not separate them:
  launchd's namespace belongs to the uid. The label is now bound to the resolved
  home path. A direct child of the ACCOUNT's home named `.rev` or
  `.rev-<suffix>` keeps the label it was bootstrapped under, so existing
  installs are untouched; anywhere else the label carries a readable part plus
  eight hex characters of the path's digest. The account's home is read from the
  password database rather than `$HOME`, because `$HOME` is something the plist
  this code writes can set.

- A service restarted with a daemon's bare environment resolves the identity it
  was installed under (H-2452). The plist and the systemd unit now export
  `REV_LABEL`, so a job the service manager brings back does not re-derive a
  different name.

- `install`, `uninstall` and `start` read the definition on disk and refuse when
  its `REV_HOME` belongs to another installation, naming both homes and the way
  out (H-2452). This is the case an explicit or INHERITED `REV_LABEL` can still
  create — a shell carrying one installation's label aimed at another's home —
  which no amount of care at the keyboard prevents, because nothing was typed
  wrong. A definition with no `REV_HOME` reads as unowned, so an older install
  stays upgradeable, and installing retires a definition left at this home's
  previous label.

- Every command says which installation it is about, and `--installation` makes
  that an assertion (H-2473, H-2526). The target used to come from whatever
  `REV_HOME`/`REV_LABEL` happened to be in the ambient environment, and nothing
  printed it back. Reads (`status`, `usage`, `routing`, `service status`, the
  bare-usage footer) now name their target, and so does each mutation's
  confirmation, because that is where an operator looks to see what they just
  did. `--installation <name|home>` ASSERTS that target and cannot redirect it:
  a disagreement with the environment refuses, exit 1, naming both candidates.
  `REV_HOME` moves the target; the flag says you meant it. The check runs once
  before the command switch, so a read surface added later cannot forget it, and
  `--installation=<value>` is recognised as well as the space-separated
  spelling. The flag is therefore usable as a guard at the top of a script,
  including on a read. `tail` and `session-spec` are exempt: their stdout is a
  machine value a caller substitutes.

#### What is running, and what built it

- A build records which commit it came from (H-2442). `dist` is gitignored and
  `rev redeploy` restarts without building, so the supervisor has always loaded
  an artifact with no provenance: on one occasion `dist/cli.js` was built the
  evening after the supervisor running it started, meaning the fleet was
  executing code that no longer existed on disk. The stamp travels beside the
  artifact rather than in a central log directory, because a file keyed by repo
  basename cannot describe two installations of one repo. A dirty tree is
  recorded, not refused — refusing would only produce builds with no record at
  all.

- The surfaces say what the fleet is RUNNING, separately from what is on disk
  (H-2489). Every surface that could be asked "what is the fleet running" would
  have read the build stamp, which on one day would have named a commit built at
  06:40 to describe a process that started at 18:01 the evening before:
  precise, healthy-looking, wrong. `build:` is the artifact; `running:` is what
  the live process recorded when it loaded, and it never falls back to the
  artifact's commit — on divergence that commit appears only as the thing nobody
  is executing. `STALE` and `UNVERIFIABLE` are answers. What is compared is a
  digest of the JavaScript in the directory, not the commit, because a dirty
  tree's commit did not produce the artifact and two rebuilds of one commit
  differ. `status`, `service status`, `/health.json` and the dashboard print
  both, and `health.json` gains the installation it was never naming.

#### Choosing and changing a release

- An installation can be pinned to an immutable multi-product release set
  (H-2454). `INSTALLATION_RELEASE` points at the selection's `ADOPTED.json`;
  every entry point then verifies the selected Rev/Helmo/Roadmap commit set and
  refuses code from another checkout.

- `rev release status | upgrade <dir> | rollback` (H-2493). A pin was previously
  moved only by a text editor: an upgrade was an unwitnessed edit, a half-written
  selection bricked every command in the installation, and going back meant
  finding and reinstalling old code. Now the whole set is verified before the
  pointer moves — each product's `dist` holds JavaScript and its `BUILD.json`
  names exactly the commit `RELEASE.json` does, built clean — and every fault is
  reported at once rather than one per attempt. `MIGRATION.json` is required in
  the release directory and is copied into the selection, so a one-way migration
  refuses a rollback in its own words even after the release directory is gone.
  The replacement is a same-directory temp file, fsync, rename, directory fsync,
  and it retains the whole previous selection inside it, so a rollback is one
  write rather than a reinstall.

- A pinned service starts through the installation's own launcher (H-2511). A
  service definition is written once and nothing rewrites it, so the path it
  names is frozen at install time — and it used to be the `cli.js` of whatever
  release was selected when the service was installed. After an upgrade, the job
  the service manager brought back exec'd the release the installation had just
  left, was stopped by the coherence check as an uncaught throw, and under
  KeepAlive was brought back to fail again. A pinned installation's definition
  now names `<REV_HOME>/service/launch.mjs`, which lives outside every release.
  It reads the selection at START, sets `argv[1]` to the resolved `cli.js` and
  imports it in this process, so signals, the exit timeout and the supervised
  pid all still reach the service manager, and everything downstream is what it
  would have been had the manager named that file directly. A release change is
  therefore picked up by a restart, with no reinstall.

- `rev release` and `rev install` are exempt from the pin check (H-2493,
  H-2522). They are the two ways out of a broken selection and cannot sit behind
  the fault. The exemption is in the module-level list as well as in each
  command's own argument: it was in the argument alone, so `rev install remove`
  threw inside the gate and never reached the declaration that it was exempt,
  leaving a hand `rm -rf` as the only route out.

#### Removing one installation's data

- `rev install remove [--confirm]` (H-2512). Every other removal Rev has keeps
  the records: `rev service uninstall` takes the definition and leaves the
  store, the controls and the selection byte-for-byte, which is right, and which
  left an operator with a hand `rm -rf` as the only way to delete an
  installation — in a shell that may be carrying the other installation's
  `REV_HOME`, with no product refusal in the way. This is a separate verb rather
  than a flag on `service uninstall`, because the difference between keeping and
  deleting every record must not be a word someone can miss. The plan prints
  first and `--confirm` is a second act. The boundary is the directories the
  installation owns, named: its Rev home and, for a home named the conventional
  way, the Helmo family's homes beside it carrying the same suffix (`~/.rev-b`
  with `~/.helmo-b`). A store in none of them is reported as left in place rather
  than followed, whether or not anything has opened it yet. Naming them beats
  trusting the directory they sit in, which under that layout is the whole
  account home — so a roster copied from `~/.rev` to bootstrap `~/.rev-b` no
  longer brings the first installation's store inside the second's boundary
  (H-2544). A home named outside the convention keeps the enclosing directory,
  which holds as far as that directory is one installation's. A standing service
  definition or a live supervisor refuses, each naming the command that clears
  it, and a `REV_HOME` containing the account's own home directory is refused
  outright. Release directories are never touched.

#### Documentation

- `INSTALLATIONS.md` — the consumer's guide to running more than one
  installation: what to set, what each refusal means, which versions form a set,
  and the backup a one-way migration makes your only way back (H-2515, H-2516).
- `ENTRY-POINTS.md` — every path to repoint when you add an installation or
  change which release one runs, and the surface that tells you it took. It
  covers the Helmo family standing without Rev as well (H-2517).
- `ISOLATION-CHECKS.md` — the reviewer's checklist: seven isolation properties,
  the commands to re-derive each against your own two installations, what to
  observe, what our own run observed, and what is not proved.

#### Reliability and tests

- The prompt tests assert what the loop compiles, not what fits in the console
  (H-2496). Nine tests read prompt text through the loop's bounded stdout tail.
  The iteration prompt is one long line and has grown past that window, so the
  `toContain` assertions were one clause away from red — and the `not.toContain`
  ones were already a false green: a mutation putting a phrase at the head of the
  prompt left the test passing, because the text was truncated away rather than
  absent. The mocks now write the compiled prompt to a file and the assertions
  read it from there.

#### Not covered by this release

- The service-definition guard is Rev's answer to an inherited label, and it
  needs a definition to read. The Helmo family installs no service, so its
  answer is a different mechanism — a durable name claimed in the store — and it
  is subject to that mechanism's own limits, which Helmo's notes state.

- What a process reports as RUNNING is a digest of the JavaScript it loaded, not
  a commit. It can tell you the code changed under a live process; it cannot
  tell you which commit a dirty-tree build came from.

- A release change is taken at the next start. Nothing in this release moves a
  running supervisor or a running loop onto new code; restarting is still a
  deliberate act.

- `rev install remove` deletes one installation's data. It is not a general
  uninstaller: it leaves release directories alone, and it will not follow a
  store that sits outside the installation home.

#### Commit coverage

Every commit in this release is represented above. This manifest makes that
claim auditable without relying on ticket-title conventions:

- `02ac9d6`, `5cbb31c`, `1d2dfdf`, `2d7bb6c`, `30ba160`, `60c8c8b`,
  `ec33ba9`, `6be02c6`, `a36af04`, `9d00b5e`
- `57e0b0b`, `4e3d6a8`, `a9ed409`, `12fb533`, `9055f6e`, `4a712d3`,
  `a14a59b`, `817dc23`, `bb7b4a9`
