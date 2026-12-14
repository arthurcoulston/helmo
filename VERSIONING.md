# Versioning

Helmo has one product version. The root workspace and the Work, Roadmap,
Runtime, and Core packages carry that same version; shipped protocol surfaces
also report it. `0.6.0` is the first consolidated version and follows the
existing public `v0.5.0` tag.

Helmo uses semantic versioning for its public compatibility surface:

- MCP tool names and argument schemas
- CLI subcommands and flags
- Work and Roadmap store schemas
- configuration and environment keys
- service labels and default ports

A breaking change to any of those requires a major version. A backward-
compatible addition requires a minor version. A compatible correction requires
a patch version. Removing an accepted argument, narrowing an accepted value,
or changing write or read meaning is breaking even when the wire shape remains
valid. Everything outside this list is internal and does not itself determine
the version.

Version 0.9 adds the optional `HELMO_BINDING` and
`HELMO_REQUIRE_BINDING` configuration keys as a backward-compatible minor
surface. Unbound single-install operator use remains accepted; an installation
that opts into the required gate deliberately narrows its own launches to the
exact versioned deed it names.

The preceding v0.8.0 entry points predate this gate and ignore the deed.
Rolling a bound installation back to v0.8.0 or earlier therefore removes the
misdirection boundary until it is upgraded to v0.9 or later again; the
two-release data/protocol compatibility window does not make the older client
deed-aware.

Version 1.0 is a major compatibility cut: Roadmap's accepted MCP status
values and readiness/go semantics change, and automated release writes require
`--ticket`. The version number does not promote the product's development stage.
[INSTALLATIONS.md](INSTALLATIONS.md#upgrading-from-v0121-to-v100) gives the
client updates, backup boundary and recovery steps. Old Roadmap rows and events
remain readable by the new version; v0.12.1 cannot safely operate on new-version
writes, so this major boundary has no mixed-writer or code-only rollback window.

Version 2.0 is a major compatibility cut on the read surface. A ticket's
history and its own state are served as bounded pages rather than whole
records, and the history pages newest first where it used to return every event
oldest first; an oversized field arrives as an elision marker naming where to
read it whole. A `rev:`-stamped unattended session is no longer offered, or
allowed, `answer_ticket` and `set_workstream`; `rev session-spec` refuses that
stamp instead of warning about it; and every launched session carries
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, set over the inherited environment with no
per-seat opt-out. The additions — a ticket's `brief`, a fourth acceptance state
`owner_assured`, Roadmap's `operator_direction` and `readiness_basis`, and five
new runtime commands — are backward compatible on their own and would have been
a minor version without the changes above.
[INSTALLATIONS.md](INSTALLATIONS.md#upgrading-from-v100-to-v200) gives the
client updates and the rollback route. Both store changes are additive nullable
columns, so unlike the 1.0 boundary this one keeps a code-only rollback: v1.0.0
reads what 2.0 writes, projecting an assured completion as unreviewed, which is
the reading that gap had before the state existed.

Within a compatible release line, the released version and its immediately
preceding compatible version are supported together for a two-release window.
That window never overrides the exact release's `MIGRATION.json` declaration or
a documented protocol, configuration, service, port or entry-point change.

## Accepted legacy spellings

An installation-qualified reference is written `<id>@<installation>`, and a
qualifier naming a different installation is refused rather than resolved —
each installation mints its own ids, so the same `H-1` in two of them is two
unrelated records. Because of that refusal, a change to what an installation
calls itself does not announce itself: references that were correct when
written simply stop resolving. So each installation answers to a declared set
of names, not one.

| Accepted | Meaning |
|---|---|
| the resolved label | What this installation calls itself now, and the only spelling a new reference is ever written in |
| `dev.helmo…` / `dev.roadmap…` | The name an area's conventional home derives standing alone, accepted when the running label is the same name under `dev.rev…` |
| the home or store path | A reference qualified by `HELMO_HOME`, `HELMO_DB`, `ROADMAP_HOME` or `ROADMAP_DB` rather than by name |

The second row is the legacy set. One installation supervised by Runtime is
named `dev.rev…` in every environment it spawns, while the same home standing
alone derives `dev.helmo…` or `dev.roadmap…`; both spellings name it, and
references in the older spelling keep resolving. **This estate has 45 of them
recorded** — see `c1/verify-qualified-refs.mjs` in the consolidation notes,
which resolves every qualified reference in both live stores and requires each
one outside the declared set to still refuse.

Accepting an alias is not minting one: `qualifiedRecordRef` hands out the
resolved label only, so the set never grows from use. The legacy set is
supported for the two-release window above; after it, a legacy spelling refuses
with the canonical spelling named in the message.

## Version 3.0 boundary

Priority writes no longer clear holds, and an explicit obstacle independently
withholds execution. This changes write meaning and requires a major version.
Legacy dependency direction and lifecycle statuses are preserved. Old writers
cannot honor obstacles or the changed hold semantics, so the migration declares
one-way compatibility and requires a coherent installation restore for recovery.

## Version 4.0 boundary

Ticket Hold is retired. Work refuses non-null capacity_hold updates, including
legacy bounded releases, while retaining historical reads, replay and explicit
null clearing. Runtime ended-claim repair accepts a concrete STOP obstacle in
place of its old hold request. These narrow accepted writes and require a major
version. Mixed older writers could reintroduce holds, so stop and restart them
against the candidate. Recovery retains the coherent one-way installation
restore contract; no historical records are mass-cleared during migration.

Version 5.0 is a major compatibility cut in configuration. Every entry point
that opens a store (CLI, MCP servers, views, the app, the remote surface and
Roadmap's migration) now refuses, opening nothing, when no installation is
named: neither `HELMO_HOME`/`HELMO_DB` (or `ROADMAP_HOME`/`ROADMAP_DB`) nor a
`HELMO_BINDING` deed. Before it, such a process silently opened and migrated
`~/.helmo` or `~/.helmo-roadmap`, which on a machine with more than one
installation can be someone else's store (GP H-3024). Narrowing what an
unset environment is accepted to mean is breaking, so it takes a major version.
Store schemas, MCP tools, CLI commands and `MIGRATION.json` are unchanged.

## Version 6.0 boundary

New Work decision returns require a nonblank `why_not_act` via MCP or
`--why-not-act` via CLI. Omitting a formerly unnecessary input narrows
accepted writes, so this is a major release. The reason rides on the
existing decision record and event. Earlier decisions still read and can
be answered. The reason does not change the identity of an already
answered ask. There is no schema change or backfill.

## Version 6.1 addition

The Runtime watcher can file one local Work assignment per observed
delivery gap. The episode is stored in existing Work metadata. This adds
an internal CLI command and changes no existing command shape, MCP schema,
store schema, or migration declaration.
