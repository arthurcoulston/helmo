# Changelog

## v6.3.0

- Default Builder seats load the writing-a-memory and writing-a-build-ticket
  skills from the selected Helmo release, alongside their installation
  overlays and custom skills.

## v6.2.0 — 2026-12-15

- Link a recorded initiative direction correction to affected Work tickets.
  The initiative shows each ticket owner's response and evidence and which
  tickets are still awaiting a response.
- The new tools are available through unified `helmo mcp`. See the
  [v6.2 upgrade notes](INSTALLATIONS.md#upgrade-to-v620).

## v6.1.2 — 2026-12-14

- The delivery gap watcher uses the lane workers’ ready queues. Tickets waiting
  on a person, a prerequisite, an obstacle, or a future date leave room for a
  lead assignment. Queued approvals and startable work still keep it quiet.
  Follow the [v6.1 upgrade instructions](INSTALLATIONS.md#upgrade-to-v610).

## v6.1.1 — 2026-12-14

- List the optional lead lane in the Runtime gap command help.
  Follow the [v6.1 upgrade instructions](INSTALLATIONS.md#upgrade-to-v610).

## v6.1.0 — 2026-12-14

- The Runtime fleet watcher gives the configured lead one Work assignment
  when a delivery lane has room and no approved work. Waiting approvals and
  work in the lane quiet the signal. Another lane can keep working.

Follow the [upgrade instructions](INSTALLATIONS.md#upgrade-to-v610).

## v6.0.0 — 2026-12-14

- New decision returns require one sentence explaining why the agent did
  not act on its recommendation. The decision card shows that reason
  alongside the recommendation. Earlier decisions remain readable.
- Prime’s default core keeps the lane guidance introduced in v5.11.1 and
  fits its existing token budget.

Follow the [upgrade instructions](INSTALLATIONS.md#upgrade-to-v600).

## v5.11.1 — 2026-12-14

- The default team guidance applies before stopping for the principal as
  well as before asking. Prime’s guidance covers delivery lanes with room
  and no approved work.

Follow the [upgrade instructions](INSTALLATIONS.md#upgrade-to-v5111).

## v5.11.0 — 2026-12-10

- Open Functions in the dashboard to see standing work, its owner, status
  history, measures, planned actions, and recorded cost. Agents can configure,
  report, list, and read functions using the Work tools. Dated observations keep
  their source. Functions do not dispatch work or trigger external actions.

Follow the [upgrade instructions](INSTALLATIONS.md#upgrade-to-v5110).

## v5.10.1 — 2026-12-10

- Approved initiatives can start in an idle lane even when the same seat is
  working in another lane. An occupied or meeting-held target lane still waits.

Follow the [upgrade instructions](INSTALLATIONS.md#upgrade-to-v5101).

## v5.10.0 — 2026-12-10

- Start and wrap a principal meeting with the [shipped procedures](agents/meeting/README.md). The seat’s loop keeps taking unrelated work. Close records the attributed handoff and releases the marked work for pickup. An abandoned mark expires.
- Ordinary loop work checks relevant corrections in the seat’s own saved notes, without a reminder on the ticket.

Follow the [upgrade instructions](INSTALLATIONS.md#upgrade-to-v5100).

## v5.9.0 — 2026-12-10

- Configure a lead to receive local Work tickets when a worker fails or
  eligible work sits idle. A separate watchdog can observe a drained fleet.
- Runtime recovers silent sessions and backs off on provider failures. An
  exhausted halt has a restoration owner. Deliberate STOP and HOLD remain
  in force.
- Runtime records tool refusals, failures, and stalls locally. Work records
  unchanged reviews repeated across launches when the cause is known.
- Go-aheads for a named lane queue in Roadmap and wake the lead in order as
  capacity opens. A confirmed busy retained workspace no longer prevents
  its worker from taking other eligible tickets.

Follow the [upgrade instructions](INSTALLATIONS.md#upgrade-to-v590).
Stop old writers and back up both stores and Runtime state before switching.
After a queued go dispatches, recovery requires that coherent backup.

## v5.8.0 — 2026-12-10

- Record and revise the lead’s understanding of the principal’s direction on
  a Roadmap initiative. With a lead configured, Runtime starts one review
  when the last open item on an Active initiative closes. It does not gate
  status changes.
- Verdicts can record review time and actions. A different seat sharing both
  the author’s brief and model records a judgment, not independent acceptance.
- A focused fix keeps the previously accepted refs and requested changes
  visible for a whole-result review.

Follow the [upgrade instructions](INSTALLATIONS.md#upgrading-to-v580).

## v5.7.0 — 2026-12-10

New and upgrading installations receive updated team, Prime, and Builder
guidance. It explains the principal's role, when to act on recorded
authority, how to write for the reader, what to hand off after planning, and
how to prove an upgrade on an existing installation.

CLI help and MCP descriptions use “principal” for the person directing the
team. Existing commands, tool names, argument keys, and record fields such
as `helmo_return_to_human`, `--needs-human`, and `awaiting_human` are unchanged.

Use the [installation upgrade procedure](INSTALLATIONS.md). Keep the
existing Runtime home, composition lock, and local overlay. Refresh the
composition from the new release. Work and Roadmap schemas and the Runtime
migration declaration are unchanged from v5.6.0.

## v5.6.0 — 2026-12-10

- Ordinary loops and roster meetings include the seat's own memory index
  without a roster edit. Workers for the same seat share it, and different
  seats have separate directories. An existing directory override still
  takes precedence.
- Seat memory stays in the Runtime home across upgrades. The shipped team
  instructions tell seats to record reusable corrections and apply them
  when similar work comes up again.

Work and Roadmap schemas and the Runtime migration declaration are unchanged
from v5.5.0. Use the [installation upgrade procedure](INSTALLATIONS.md) and
keep the existing Runtime home.

## v5.5.0 — 2026-12-10

- Back up a stopped Work store, including committed WAL records, and restore
  Work and Roadmap backup images into new locations. Restore verifies identity,
  schema, and integrity before exposing either canonical database.
- Keep the Runtime home, release selection, and any binding deed separately.
  Repoint launchers and services, re-supply credentials from their protected
  store, and verify records before resuming work. The
  [installation guide](INSTALLATIONS.md#back-up-and-restore-a-stopped-installation)
  walks through the procedure.
- Run `helmo work friction --issue-draft` for local Markdown. It flags possible
  private paths and hosts for review and sends nothing.

- Installations using the optional intake or refinement integrations must
  supply their prompt root, executor, or isolated module paths in Runtime
  configuration before upgrading. See the [Runtime guide](packages/runtime/README.md).

The Work and Roadmap schemas and the Runtime migration declaration are unchanged
from v5.0.0. Follow the [upgrade guide](INSTALLATIONS.md#upgrading-from-v500-to-v550).

## Previous releases

See the [changelog through v5.0.0](https://github.com/arthurcoulston/helmo/blob/v5.0.0/CHANGELOG.md)
and the [tagged releases](https://github.com/arthurcoulston/helmo/releases).
