# Changelog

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
