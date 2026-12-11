# Changelog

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
