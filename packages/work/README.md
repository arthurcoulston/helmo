# Helmo

Agent work record: **agents write, humans read and meet.**

A self-hosted, platform-agnostic work dashboard for AI agent teams. Agents (Claude Code, Codex, any MCP-capable agent — mostly headless bash loops) create and manage tickets through MCP tools. The human never edits: they read a view, and they work the `awaiting_human` queue in conversation with a summonable orchestrator. Status is self-reported, backed by evidence links; provenance comes from an append-only event log.

![The Helmo view: the questions awaiting the human sit at the top of the board, each with the agent's recommendation and with options where the choice is genuinely open, under a row counting what awaits you, what is in motion, and what has been spent](docs/dashboard.png)

That view is the whole interface. Helmo exists for the moment your agents outrun your ability to re-read everything they did: what needs you is at the top, "done" without an evidence link surfaces as a flagged claim, and every line traces to who wrote it — which agent, which model, at what cost.

- Product: [helmo-product-description.md](helmo-product-description.md)
- Design (schema, IDs, tool surface): [helmo-v0-design.md](helmo-v0-design.md)
- Orchestrator context (summon this to run a meeting): [HELMO-ORCHESTRATOR.md](HELMO-ORCHESTRATOR.md)

## Status

MVP. The store, MCP server, read-only view, smoke test, and explicit product
acceptance gate are dogfooded on Helmo's own development. The MVP gate is
`npm run build`, `npm test`, and `npm run smoke`; publication is a separate
release decision.

## Install

**Agent-led install is the primary path.** Tell your agent: *"I want to use Helmo — install it and set it up."* and point it at the product's [AGENT-INSTALL.md](../../AGENT-INSTALL.md). It runs the install end to end and returns your dashboard link and meeting instructions.

For an immutable multi-product installation, set `INSTALLATION_RELEASE` to
its `ADOPTED.json`. Every Helmo entry point verifies the selected
Rev/Helmo/Roadmap commit set and refuses code from another checkout.

Running more than one installation, or changing which release one runs? Helmo's
three entry points — `helmo-cli`, `helmo-mcp` and `helmo-view` — are each a path
something in your setup names, and a running view or MCP server keeps the code
it loaded until it restarts. The checklist of every path to review, and the
surfaces that tell you what is actually running, is
[ENTRY-POINTS.md](../../ENTRY-POINTS.md) at the repository root — it
covers the Helmo family standing without the runtime as well.

Manual setup, if you prefer:

```
git clone https://github.com/arthurcoulston/helmo.git
cd helmo
npm ci
npm run build
npm test
npm run smoke
```

That is the isolated cold setup: it needs no sibling project and the smoke uses
a fresh temporary database. Two design-source drift comparisons report skipped
when the private estate source is absent; the vendored copies are still tested.
Helmo requires Node.js 20 or newer.

The store is a single SQLite file (WAL), default `~/.helmo/helmo.db`, override with `HELMO_DB`.

### Connect an agent (MCP, stdio)

Each agent's MCP config launches the server with the agent's identity:

```json
{
  "mcpServers": {
    "helmo": {
      "command": "node",
      "args": ["/path/to/helmo/dist/server.js"],
      "env": {
        "HELMO_ACTOR": "{\"name\": \"builder-loop\", \"kind\": \"agent\", \"model\": \"claude-sonnet-5\", \"version\": \"1.0\"}"
      }
    }
  }
}
```

For Claude Code: `claude mcp add helmo -e HELMO_ACTOR='{"name":"...","kind":"agent","model":"...","version":"1.0"}' -- node /path/to/helmo/dist/server.js`

Tools include ticket creation, reading, updates, links, human questions and
answers, workstream budgets and seats, record-hygiene scanning and disposition, plus
`helmo_record_product_completion`, `helmo_record_acceptance_verdict`,
`helmo_request_focused_fix`,
`helmo_check_product_acceptance`, `helmo_acceptance_holds`, and `helmo_acceptance_coverage`. The tool descriptions teach correct usage;
no separate convention doc is required.

Workflow-bound tickets use immutable definitions, attempts, manifests,
requirements, decisions, admissions, and outcomes. Admission is checked in the
same transaction as every supported start or resume. Replacing or revoking a
decision, or explicitly superseding a manifest, appends an invalidation,
quarantines only the affected attempt and its downstream stage descendants,
and makes later admission fail closed. A quarantined ticket cannot be closed,
cancelled, relabelled, reparented, cloned, or unbound; sibling branches and the
historical records remain intact. Ordinary tickets retain their existing
lifecycle semantics.

An installation administrator — the environment's `HELMO_ACTOR` as a human or
orchestrator, outside any Rev session — installs and versions definitions and
starts, retries and cancels runs and attempts with `helmo-cli workflow-*`;
`workflow-show` reads them. The authority rule, revision semantics and its
security review are in [WORKFLOW-ADMIN.md](WORKFLOW-ADMIN.md).

### Product acceptance

Product acceptance is an explicit gate, separate from ordinary ticket status
and review type. A builder records the exact source under review as
`repo@<full 40-character commit>` with each commit's author. A non-author
reviewer records PASS or FAIL against exactly those refs. A missing or failed
verdict blocks acceptance; a new completion after remediation makes the old
verdict stale and requires a new handback. Closing a ticket or writing “PASS”
in prose does not satisfy this gate, while generic review tickets keep their
normal lifecycle.

When the exact work brief is known, the builder and reviewer each record its
SHA-256 as `brief_sha256` (`--brief-sha256` in the CLI). Hash the bytes of the
brief actually used, not the whole session prompt, a mutable ticket link or a
reviewer's rewrite. An offer covering someone else's work can also record that
artifact author's known `author_context` with their model and brief digest.
Another seat running the same recorded model against the same brief can leave
a PASS or FAIL as a judgment. It does not count toward independent acceptance.
If the offer records a brief for the reviewer's model, omitting the reviewer's
digest also leaves a judgment rather than proving independence. Offers without
recorded brief provenance retain the prior acceptance rules.

A verdict can carry `review_activity` (`--review-activity` JSON). Set
`elapsed_ms` from a clock started at the beginning of the review, not from the
time since the builder offered it. Record only actual actions as `{kind, ref}`,
using `opened` or `ran` with an immutable commit or file at that commit, a
`work-event:<seq>` reference, or a shareable HTTP(S) URL without credentials,
query or fragment. A test file can identify the check run without recording the
command line. Omit unknown time or actions. Do not include raw tool arguments,
outputs or transcripts. The reader labels these observations
`reviewer_reported`, meaning Helmo did not independently observe them.

Read the result with `helmo work acceptance-check --ticket H-n` or
`helmo_check_product_acceptance`. The governing independent verdict is in
`verdict`, and recorded non-independent judgments are in `judgments` even
when another review governs. `helmo work verdicts --since-seq 0` also shows
activity and the judgment reason across rounds.

For a focused fix, the reviewer calls `helmo_request_focused_fix` with
`completion_seq` from the current acceptance read and `changes` naming the
passages or behaviors to change. The CLI equivalent is
`helmo work request-focused-fix --ticket H-n --completion-seq N --changes TEXT`.
The request needs a previously accepted offer on that ticket. It is not a
verdict and does not revoke the existing acceptance or change ticket status.
If the current offer fails review, record FAIL separately on those refs.

The worker and reviewer see the same `focused_fix.baseline.refs` and
`focused_fix.changes` in the acceptance read and the new completion response.
Start from the baseline. For each repository, compare the two exact commits
(for example, `git diff BASE REVISION` in that repository), inspect deletions as
well as additions, and check the whole result before recording a verdict on
the new refs. A rejected replacement does not move the baseline. An accepted
replacement is identified by `focused_fix.resolved_by`. The latest request
stays readable and earlier requests remain in ticket history.

Release scripts can require the intended manifest directly:

```
helmo-cli acceptance-check --ticket H-42 \
  --refs '["helmo@0123456789abcdef0123456789abcdef01234567"]'
```

The command exits zero only for an independent PASS on that exact manifest.

A caller holding a commit rather than a ticket id — a publication gate deciding
whether a branch may be pushed — asks the same gate from the other end:

```
helmo-cli acceptance-holds --repo helmo
```

It lists every completion still pending or failed on that repo's commits, with
the ticket holding it, and exits zero only when there are none. Ticket status
does not participate: a closed ticket holds an outstanding verdict exactly as
an open one does. `--refs '[...]'` asks about one exact manifest instead.

An empty answer there means nothing recorded is holding those commits — never
that anyone reviewed them. Who HAS judged them is a second question:

```
helmo-cli acceptance-coverage \
  --refs '["helmo@0123456789abcdef0123456789abcdef01234567"]'
```

Each commit comes back with the tickets whose current completion names it,
their acceptance state, and each reviewer's own standing verdict — so one
reviewer having passed it reads differently from nobody having been asked,
which through the holds read alone it does not. It exits zero whatever it
finds: how many reviews a destination requires is the caller's policy, not a
fact this record holds.
Actor names, models, harness versions, and authors are provenance asserted by
the callers; Helmo records and checks those assertions but does not authenticate
their real-world identities.

### The view (read-only)

```
npm run view    # http://localhost:4400
```

### Run a meeting

In your agent session (Claude Code, Codex): *"Summon helmo orchestrator"* → load [HELMO-ORCHESTRATOR.md](HELMO-ORCHESTRATOR.md) as context. The orchestrator walks you through the awaiting-human queue and records your answers.

## Development

```
npm test        # includes the core invariant: tickets rebuild exactly from the event log
npm run smoke   # asserted MCP lifecycle + a deliberate rejected CLI operation
npm run demo    # stage the fictional board behind the screenshot above, in a throwaway db
```

Note: `better-sqlite3` uses a prebuilt binary when one matches your Node
version; otherwise it compiles from source, which needs a C toolchain and
Python ≥ 3.8 (node-gyp). If install fails in `node-gyp rebuild`, an old
`python3` on your PATH is the usual culprit — on macOS,
`PYTHON=/usr/bin/python3 npm install` fixes it.

## Prior art

Helmo sits in a small family of agent work-trackers and owes a nod to
[beads](https://github.com/steveyegge/beads), Steve Yegge's git-backed issue
graph that gives coding agents long-horizon memory of their own work. If what
you want is agent memory — epics, dependency graphs, issues that travel with
the repo — use beads; it is excellent at that.

Helmo's center of gravity is the other side of the table: the human who has to
trust the work without re-reading it. Agents write; the human reads a view and
answers a queue. Hence the append-only event log with full actor provenance
(who wrote, which model, which harness), "done" without an evidence link
surfacing as a flagged claim rather than a fact, an `awaiting_human` queue
designed to protect the operator's attention, and per-ticket metering of what
the work actually cost. Same genus, different optimization.

## License

[MIT](../../LICENSE)

## Ongoing functions

Use **Functions** in the dashboard (or open `/functions`) for standing
responsibilities that do not end when an initiative ships. After the principal
and lead agree to a new function, use `helmo_configure_function` and cite that
decision. The owner can update the full definition without replacing the
creation decision. Link roadmap initiatives that changed the function, Work
tickets or recurring templates that implement planned work, and exception
tickets. A one-off action needs a due instant or a ticket with a scheduled date.
Linking does not edit the tickets, reroute their owners, or admit unattended work.

`helmo_list_functions` can filter by initiative or ticket. Use
`helmo_get_function` for the dashboard record and older reported statuses.
`helmo_report_function` accepts dated observations and a source. An owner
judgment also carries a reason. A planned function uses its latest due action
for status, regardless of any separately reported status. Completion means the
Work ticket is done, including a completed pass that found nothing to change.
An unsuccessful pass must not be closed as done. Uptime is completed actions
out of up to the ten latest due actions, including scheduled slots with no
instance. For an outside function, choose reported status and a freshness
threshold. Missing and stale status observations read unknown. Stale measure
values remain visible with their source and observation time.

Cost uses Work events dated in the preceding UTC calendar month for linked
tickets and instances of linked templates. Amounts retain their reported basis,
including estimates, and exclude outside bills and work without recorded cost.
A measured zero is different from no cost observations. The page is read-only.
A report does not dispatch a ticket or trigger an outside action.
