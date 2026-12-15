# Installations — running more than one, and changing which release it runs

Rev, [Helmo](https://github.com/arthurcoulston/helmo) and the
[roadmap](https://github.com/arthurcoulston/helmo-roadmap) can be installed more
than once under one operating-system account, each with its own records,
controls, service and selected version. This is the document for doing that:
what an installation is, how to put a released set on, how to upgrade it, how to
go back, and how to take one off without touching the other.

Rev is the home for it because Rev is the only one of the three with the release
verbs — `rev release status | upgrade | rollback`, `rev install remove` — and
the only one that resolves a whole Rev+Helmo+roadmap set rather than its own
code alone. Each product still documents its own install identity and targeting
in its own docs, and a Helmo-family installation is supported standing without
Rev at all:

For an independent review of those guarantees, including a two-installation
checklist and the public tests, see [ISOLATION-CHECKS.md](ISOLATION-CHECKS.md).

[AGENT-INSTALL.md](AGENT-INSTALL.md) stands a first installation up across all
three areas. Each area's own install identity and targeting:

- Work — `HELMO_HOME` / `HELMO_DB`, `HELMO_INSTALLATION` (with
  `HELMO_LABEL`, `ROADMAP_LABEL`, and `REV_LABEL` accepted during the
  compatibility window),
  `--installation <name|home|db>`, and qualified record references
  (`H-42@<label>`).
- Roadmap — `ROADMAP_HOME` / `ROADMAP_DB`, `HELMO_INSTALLATION`, and the same
  legacy keys and `--installation` assertion.
- Runtime — `REV_HOME`, `HELMO_INSTALLATION`, the roster, and the service.

## Reporting friction and lessons

To turn your installation's friction inbox into a local Markdown draft, run
this from the same installation environment you use for Work commands.

```bash
helmo work friction --issue-draft
```

The draft includes every report in groups needing triage. Add `--all` to
include groups already triaged, or `--group <key>` to draft one group's
reports. Get the key from `helmo work friction --all`. The command prints to
your terminal and sends nothing.

Review the whole draft and rewrite it in general terms. Lines marked
`[REVIEW PRIVATE]` may contain a private path or host. Unmarked lines can
still contain private details. Leave out names, quotes and private facts.

File friction at [Helmo's GitHub issues](https://github.com/arthurcoulston/helmo/issues).
Share lessons there too, or propose a documentation change in a pull request.
**Issues and pull requests are public. Posting is your choice to publish.**
Keep private details out of GitHub and share them privately if needed.

## Upgrading from v2.0.0 to v4.0.0

This is the route for an installation still on v2.0.0. It crosses
the 3.0 and 4.0 boundaries in one step, and **it is one-way**. Read the
[v4 changelog](https://github.com/arthurcoulston/helmo/blob/v5.0.0/CHANGELOG.md) breaking section first. The sections below on 3.0 and
4.0 explain each boundary on its own.

Before the window:

- **Build the release directory and copy in its declaration.** Check out the
  `v4.0.0` tag and run `npm ci && npm run prepare:cold && npm run build`. Write
  `RELEASE.json` naming the tag's commit and copy
  `helmo/packages/runtime/MIGRATION.json` beside it, as under *Installing a
  selected release*. It declares `one_way` with `rollback.supported: false`.
- **List every writer.** That means the supervisor, every Work, Roadmap and
  Run view, and every MCP server any client holds open, attended sessions
  included. Each one must be stopped before the first v4 command and
  restarted on v4 afterwards. Old code ignores obstacles and can still create
  holds, so a mixed fleet is unsafe.
- **Check your callers** against the breaking list. A caller that sets a
  non-null `capacity_hold` will now be refused; it needs `depends_on`,
  `obstacle` or `not_before` instead. A tool that repairs ended claims must
  send `obstacle` instead of `hold`. A client that pins the MCP schema's
  `$schema` or `execution` stamp will see different values.

The window:

1. **Stop everything** from the list above (`rev stop`, the views, the MCP
   clients). Confirm that no process holds either store open; for example,
   `lsof` on each store returns nothing.
2. **Take the coherent backup**: `REV_HOME` whole (roster, controls, `state/`,
   selection file), and both stores **with their `-wal` and `-shm` sidecars**,
   all from this one stopped moment (see *Which versions go together*). Hash
   the copies themselves. Opening a live store, even with `sqlite3 .schema`,
   checkpoints its WAL and changes the main file's bytes, so a hash of the live
   file stops matching the copy.
3. **Repoint every path that names the old release directory.** That includes
   the roster's `helmo_cli` and `helmo_mcp_server`, any `mcp_extra` file, and
   MCP client configurations. [ENTRY-POINTS.md](ENTRY-POINTS.md) is the
   checklist.
4. **Select the release** with the new release's own Runtime CLI:
   `rev release upgrade <v4 release dir> --ticket <id>`. It prints the
   `one_way` declaration and its limit as it selects.
5. **Start the installation**: `rev release activate` (or restart the service),
   the views and the MCP clients. The first v4 process that opens a store
   migrates it. Work gains `tickets.obstacle` and the notice, friction and
   workflow-administration tables. The Roadmap schema does not change.
6. **Verify.** `rev release status` names the v4 commit, and `rev status`
   shows the supervisor running it. Each view answers. Existing tickets read
   with the same status, dependencies, holds, brief and completion account as
   before, and a legacy `blocks` edge also reads as `depends_on`. Roadmap
   projects list as before.

**Going back to v2.0.0 is a restore, not a rollback.** `rev release rollback`
refuses out of v4 and quotes the declared limit. That refusal is correct:
v2.0.0 code over v4 data would ignore obstacles and clear holds on
reprioritization. To return:

1. Stop everything again, exactly as in step 1.
2. Move the current `REV_HOME` and both store directories aside **whole**.
   This preserves every post-upgrade write for reconciliation.
3. Put the backup back: `REV_HOME` (with its selection file naming v2.0.0 and
   its roster naming v2.0.0 paths) and both stores with their sidecars.
4. Repoint the MCP client configurations back, then start on v2.0.0.

The documented limit is that **anything written after the backup is not in the
restored installation.** That covers tickets, notes, obstacles and closures
recorded on v4. Read them out of the preserved copy and re-file them on v2.0.0
by hand. Never copy rows between stores by id: the restored store mints new
ids from its pre-upgrade counter, so it will reuse ids that the preserved copy
already gave to different tickets.

## Upgrading to v3.0.0

Version 3.0 preserves the direction and data of legacy `blocks` links while
adding `depends_on` as their clearer agent-facing spelling. Both remove the
same relationship. A priority update now preserves every existing hold;
release or classify a hold explicitly. Existing untyped reasons remain
unclassified. There is no history rewrite or inferred owner/category.

The new nullable `tickets.obstacle` field is an execution condition. Earlier
code ignores it and may start blocked work; it also clears holds when priority
changes. This is a one-way data compatibility boundary even though the column
is additive. Back up both stores and the runtime roster, controls and selection
in one stopped window. Account for all writers, including attended MCP servers,
and restart them on the adopted release before allowing new writes. A mixed
old/new fleet is unsafe. Code-only rollback is refused by `MIGRATION.json`;
recovery requires the coherent pre-adoption backup, with post-upgrade records
preserved and reconciled through the installation's existing recovery procedure.

Agent callers may keep their old `blocks` calls and read shapes. New callers
can use `depends_on: [A]` on creation or `type: "depends_on"` when linking;
reads add `depends_on` beside unchanged `deps`. `helmo_explain_readiness` and
`helmo-cli explain --ticket H-n` expose a bounded graph without changing the
record. Supply the worker's route to compare its exact queue. A ready candidate
still needs live workflow admission and a worker; missing routing/capacity is
unknown. Existing explicit direct claims retain their queue-only date, sitting
and dependency exceptions, and explanations name that distinction.

## One installation needs nothing here

The single-installation path is still the primary one. Its stores stay at
`~/.helmo` and `~/.helmo-roadmap`, and since v5.0.0 every entry point names
them: `HELMO_HOME=~/.helmo` and `ROADMAP_HOME=~/.helmo-roadmap` (or the `_DB`
keys) wherever a launcher starts one. A process that names none refuses rather
than taking the default, which on a shared machine may be another
installation's. With that set and no release selected, it keeps working: the agent-led install in
[AGENT-INSTALL.md](AGENT-INSTALL.md) remains the way to stand a first
installation up, and everything in the rest of this file is opt-in.

Nothing below changes another default. If you run one installation and are happy
running the code your checkouts hold, you are done — read on when you want a
second installation, a pinned version, or a removal you can trust.

The agent-launch migration path does not retain that compatibility default. A
bound launcher carries a versioned installation deed through `HELMO_BINDING`
and sets `HELMO_REQUIRE_BINDING=1`;
the deed binds the installation name to both stores, the release selection and
Runtime control identity before any store is opened. To migrate an existing
single installation, first create and verify that deed from its current homes,
stores, selection and service identity, then repoint its launchers. Do not turn
on the requirement first: a missing or label-only binding is intentionally a
hard refusal, not a request to rediscover `~/.helmo`.

The deed is JSON with `version: 1`, a stable `id`, `installation`, `release`
(`null` when unpinned), absolute `work.home`/`work.store`, absolute
`roadmap.home`/`roadmap.store`, and `control.home`/`control.service`. Every
agent entry point receives the absolute deed path as `HELMO_BINDING` plus
`HELMO_REQUIRE_BINDING=1`. The front command, old binary aliases, unified and
per-area MCP servers, app/views, Runtime commands, service launcher, loop
sessions and their subprocesses all carry and check the same deed. A copied
record command or endpoint whose ambient home, store, name, release or control
identity disagrees refuses before returning records or acting.

This boundary prevents a correctly launched agent from being accidentally
misdirected by its working directory, `HOME`, `PATH`, a copied command, or an
inherited environment. It is not filesystem isolation from another process
running as the same operating-system user: such a process can edit or repoint
`HELMO_BINDING`, or open the SQLite stores directly. Use separate OS identities
or another isolation boundary when that is the threat being addressed.

## What an installation is

An installation is one identity that binds five things together: the **code**
it runs, its **records**, its **ports**, its **service name**, and its
**controls**. Every read surface names it, and every mutation confirms it, so
the question "which installation did that just happen to?" always has a printed
answer.

Rev prints it as `installation: <label> (<home>)` — on `status`, `usage`,
`routing`, `service status`, the bare-usage footer, and on each mutation's own
confirmation, because the output of the thing you just ran is where you look to
see what you just did. (`tail` and `session-spec` are the two exceptions: their
stdout is a machine value a caller substitutes, and both already carry the home.)

**How the name is resolved.** In order:

- `HELMO_INSTALLATION`, when it is set. Rev's own service install writes it into the
  service environment, so a job a service manager brings back with a bare
  environment resolves the identity it was installed under instead of
  re-deriving a different one.
- Otherwise the legacy `ROADMAP_LABEL`, `HELMO_LABEL`, and `REV_LABEL` keys are
  accepted through the two-release compatibility window. If multiple accepted
  keys are set, they must agree or startup refuses.
- Otherwise it is derived from the resolved Rev home. A **conventional home** —
  a direct child of the account's home directory named `.rev` or `.rev-<suffix>`
  — keeps the label it is already bootstrapped under: `~/.rev` → `dev.rev`,
  `~/.rev-b` → `dev.rev.b` (systemd unit `rev-b`). Such homes cannot collide
  with each other, so the rule is safe by construction rather than by naming
  discipline. **Anywhere else**, the label carries a readable part plus eight
  hex of a SHA-256 of the resolved home path:
  `/srv/customer-a/.rev` → `dev.rev.customer-a.3f9a…`. Stable across restarts,
  distinct per installation, no new state store.
- The account's home for that test comes from the password database, not from
  `$HOME`. A service manager hands a daemon an environment the software under it
  may have written, so an identity keyed on `$HOME` would be keyed on something
  a second installation can set. `$HOME` still decides *where* a service
  definition file is written.
- The path is resolved, not `realpath`ed: a home reached through a symlink is a
  second identity, and `REV_LABEL` is the override for that.

Suffixes beginning with `roadmap` at a name boundary are reserved for the
roadmap side of the family convention. For example, `.helmo-roadmap` and
`.helmo-roadmap-b` are the roadmap homes for the bare and `-b` installations;
they are not paired as Helmo homes for `.rev-roadmap` or `.rev-roadmap-b`.

Two homes with the **same basename** therefore get distinct service labels —
`/srv/customer-a/.rev` and `/srv/customer-b/.rev` are two installations, not
one. This matters more than it looks: a service manager's namespace belongs to
the uid, not to `$HOME`, so two installations under one account share one
bootout and kickstart address no matter where their definition files live.

A Helmo-family installation standing without Rev names itself the same way
through `HELMO_INSTALLATION` (with the legacy product keys still accepted), which is why those
products can be installed independently and still answer the same question.

**`installation: UNCLEAR`.** Rev refuses to claim a name it cannot stand behind.
The inherited case needs no flag to go wrong: a supervisor copies its
environment into every session it spawns, `REV_LABEL` included, so a command run
with a different `REV_HOME` can be *named* by one installation and *aimed* at
another. The label itself cannot detect that — any process can set it — but the
service definition installed under that label can, because it records the
`REV_HOME` it was installed for. When the two disagree, reads still read (they
are safe from any context, and an operator watching a fleet depends on that) but
they print `installation: UNCLEAR` and name both homes. Mutations refuse.

**`--installation <name|home>` asserts; it never redirects.** It takes either
spelling because those are the two you have in front of you: a label a status
line printed, or a home path a roster or service definition names. A
disagreement with the environment is a refusal, not a precedence rule — there is
deliberately no flag that *changes* the target. `REV_HOME` does that, and the
flag is how you say you meant it. (Helmo and the roadmap take a third spelling,
a store path, for the same reason.) Write it with a space or an `=`; all three
products take both, and all three assert on every command, reads included, so
the flag is usable as a guard in a script.

### The ports this installation serves, and the retired ones it answers for

One installation runs **one app process**: `helmo serve`, on
`HELMO_APP_HOST`/`HELMO_APP_PORT`, default `127.0.0.1:4400`. It serves the work
record at `/`, the roadmap at `/roadmap`, the runtime at `/run`, and one
machine reading at `/health.json`. The host must be a loopback address and
startup refuses anything else — the app is a local surface, and the way to
publish it is a reverse proxy you configured on purpose.

A setup that reached a *separate* dashboard on its own port has that URL
written into bookmarks, notes and records, and a hash fragment like `#R-42` is
never sent to a server — so nothing downstream can rescue the URL once nothing
is listening on the port. Each installation therefore configures its own
**retired listener set**, and the one thing it must never do is inherit
somebody else's:

```bash
export HELMO_LEGACY_LISTENERS='[{"port":4410,"route":"/roadmap"},
                                {"port":4500,"route":"/run"},
                                {"port":4300,"route":"/"}]'
```

- **It defaults empty.** A second installation that starts the same release
  binds its app port and nothing else. Retiring a port is a thing the operator
  who retired it says out loud, once, in that installation's environment.
- **Each listener binds `127.0.0.1` and answers only `301`.** The `Location` is
  built from this installation's configured app host and port plus the route,
  and never from the request's `Host` header — a redirector that trusted `Host`
  would forward a caller wherever the caller asked.
- **`Location` carries no fragment**, which is what lets the browser reattach
  the caller's own `#R-42` to the route it lands on.
- **A port something else already holds refuses the whole start.** Not a
  warning and not a partial start: every listener the attempt had opened is
  closed again, and the port stays with its owner. That is the guard that keeps
  one installation's retired set from taking a port from the other
  installation, from an unrelated service, or from a product you also run.
- **The app and its retired ports must be distinct**, and they all close
  together on `SIGTERM`.

`helmo serve work`, `helmo serve roadmap` and `helmo serve run` still start one
dashboard each on its own port, unchanged. They are the compatibility
surfaces; the app is what a new installation runs.

## Installing a selected release

An installation can either run whatever code its entry points were started from
— the unpinned arrangement above — or be **pinned** to an immutable release set.
Pinning is what makes "which version is this installation on?" a question with
an enforceable answer.

A **release directory** holds one Helmo checkout, with all three shipped
packages built, plus two files that describe the set:

```
releases/2026.10-2/
  RELEASE.json        commits: { helmo } — the one commit this product was built from
  MIGRATION.json      data_compatibility + rollback — what this release does to your data,
                      copied in from the Helmo checkout you built (see below)
  helmo/
    packages/work/dist/       built, with its BUILD.json stamp
    packages/roadmap/dist/
    packages/runtime/dist/
```

Selections made before C1 used sibling `rev`, `helmo`, and `helmo-roadmap`
components. That layout remains readable and selectable so an installation can
inspect its current release and roll back across the consolidation boundary;
new releases use the one-component layout above.

An MCP client configuration written against that older layout names
`<release>/helmo/dist/server.js` or `<release>/helmo-roadmap/dist/server.js`.
One command after the build adds those two paths back to a staged release as
forwarders, so such a configuration keeps reaching the same server until
2027-04-01:

```bash
node scripts/stage-legacy-launch-paths.mjs /srv/releases/2026.10-4
```

It refuses a three-component release, where those paths are the real builds.
[COMPATIBILITY.md](COMPATIBILITY.md) has the window and what the forwarders
do and do not change.

The release's **id is its directory's name**. A selection records both the id
and the directory, so a set carrying an id of its own could disagree with where
it is.

A **selection file** is the one file that decides what the next process loads.
Point the installation at it with `INSTALLATION_RELEASE`, then select a release:

```bash
export INSTALLATION_RELEASE=~/.rev-b/release.json
rev release upgrade /srv/releases/2026.09-1
rev release status
```

`rev release status` is what you read to see where an installation stands: the
selected release and directory, when it was selected, each component's commit,
the data-compatibility declaration, and whether there is anything to roll back
to. An unpinned installation says so plainly rather than pretending to a version.

A **release write has to say what it is for.** `upgrade`, `rollback` and
`activate` change the code the installation runs next, so a run that nothing is
reading — stdin is not a terminal, or `REV_LOOP` names a supervised loop
session — is refused unless it names a ticket:

```bash
rev release upgrade /srv/releases/2026.09-1 --ticket H-1234
```

Typed at a terminal, no flag is needed: being there is the answer. The id is
checked for shape and against no store, so this still works when the
installation is too broken to ask anything. `rev release status` reads and is
never gated.

Beside the selection, `activation.json` is the deployment record. Selection
writes it as `selected`; rollback writes `rolled_back`; the activation driver
then owns `activating`, `running`, and `failed`. A running record is evidence,
not intent: it names the effective installation identity and the release and
component refs observed from the processes that loaded them. Every state keeps
an explicit recovery instruction. `rev release status` reads both files and
calls a record stale when it describes a different selection, partial when its
required fields are absent, and unrecorded when activation has supplied no
evidence. A running record also declares the complete required-process set;
each observation carries its exact command, loaded refs, installation identity,
and the time an identity write/readback passed. Status probes each recorded PID
and command afresh, requires unique process names, and compares the record's
complete component set with the selected release. It prints `UNVERIFIED` if
coverage, identity, refs, selection, or liveness disagree. It never promotes
`selected`, saved phase, or a `BUILD.json` stamp to “running,” and a broken
selection cannot hide the independently readable recovery instruction in the
activation record.

A dead recorded supervisor pid is not by itself a down fleet. launchd and
systemd restart the supervisor on their own — that is the point of the stable
launcher — and the replacement comes back on the same release under a new pid.
So a supervisor that starts outside an activation re-attests its own evidence
in the record, and only when the bytes it loaded are the selected release's own:
loaded code under `<release directory>/<component>/…` carrying that component's
selected commit. A supervisor back on anything else leaves the record saying so.
Where the record was not reconciled, status asks the supervisor's `RUNNING`
marker before concluding anything, and reports `RESTARTED` with the live pid and
the build it loaded instead of `NOT RUNNING`. Recovery is printed only where
something needs recovering: a healthy running record's recovery instruction is
how an operator *would* roll back, and printed under a false `NOT RUNNING` it
reads as advice to abandon a correctly running release.

Activate an already selected set with `rev release activate`. It records the
attempt, asks the existing supervisor to drain at the next poll, lets every
in-flight iteration finish its close-out, and relies on the stable service
launcher to start the selected release only after the old supervisor exits.
The drain uses Rev's configured grace and escalation; the detached restart
watch records `failed` with the exact recovery command if no replacement
supervisor returns. A replacement supervisor records `running` only after its
installation identity and selected component refs survive durable readback.

From then on **every entry point verifies the set before it does anything** —
every Rev CLI invocation and the supervisor, and the Helmo MCP servers Rev
spawns for its sessions, which are given the selector. Missing code, a mixed set, or
code running from a shared checkout rather than the selected directory refuses
before the roster is even read. That is the property that stops a rebuild of a
development checkout reaching a pinned installation.

**Install the service after pinning**, with `rev service install`. For a pinned
installation it writes `<REV_HOME>/service/launch.mjs` and the service
definition names *that* file rather than a `cli.js` inside a release directory.
The launcher resolves the selection at start and hands over in the same process,
which has two consequences worth knowing:

- It reads the selected directory's `RELEASE.json`: a one-component release
  starts `helmo/packages/runtime/dist/cli.js`, while a historical
  three-component release starts `rev/dist/cli.js`.
- A release change is picked up by a **restart**, with no reinstall. That is
  exactly what the upgrade's own output promises.
- The service manager's signals, its exit timeout and the pid it supervises all
  reach the supervisor itself, so drain, `rev stop` and the sentinels behave as
  if the manager had named the supervisor directly.

On macOS a reinstall waits for the old job to finish its bounded launchd drain
before bootstrapping the replacement. If that bootstrap fails, Rev restores the
previous definition and starts it again rather than leaving the installation
down.

If the launcher cannot resolve the selection, it refuses in one line naming the
installation and the repair, and exits non-zero on purpose: the manager retries,
so repairing the selection brings the supervisor back with no command run.

## Upgrade to v5.9.0

Build the tagged Work, Roadmap, and Runtime together. Follow the stopped
upgrade procedure above and keep the pre-upgrade backup of both stores and
Runtime state. Stop old writers before selecting the new release. After a
lane go is dispatched, older Roadmap code cannot replay the new event, so
recovery uses the stopped backup rather than a code-only rollback.

To queue an initiative, use the existing go-ahead operation with a
configured Runtime lane and lead seat. The initiative shows as Ready until
the lane has room. The lead then receives a Work assignment to compose
the build tickets and move the initiative to Active. Omitting the lane
retains the manual Planned flow.

Provider retries back off to the configured `limit_wait_seconds` ceiling.
When retries are exhausted, the halt remains visible and the configured lead
gets the local restoration ticket. If the lead is the seat that halted,
Runtime looks for an independent peer. Fix the cause before running
`helmo run resume <worker> --worker --restore`. A deliberate STOP or HOLD is
not a restoration request.

Runtime records bounded tool refusals, failures, and stalls in the local
Work friction inbox. Work can also record an unchanged verdict repeated in
a later launch on the same completion. Read the inbox with
`helmo work friction`. These records send nothing off the installation.

If a workspace runner reports a confirmed busy retained copy before
dispatch, Runtime preserves the reservation, lets the worker draw other
work, and retries the original ticket. An unproved observation still
halts rather than allowing a session to use the copy.

## Give fleet health a lead seat

In the installation's `roster.toml`, set `lead_seat = "lead"` under
`[global]`. Use a configured seat with one worker. The seat name defaults
to the loop name. Normal service install and pinned release activation
install the watchdog when a lead is configured. To add it without restarting
the supervisor, use `rev service watch-install`. Use `rev service
watch-uninstall` to remove just the watchdog, including before rolling back
to a release that predates it. `rev service uninstall` removes both
jobs and preserves their records.

A separate launchd job or systemd user timer checks about once a minute.
After 25 minutes, an enabled worker or supervisor still down causes a local
Work ticket assigned to the lead. Worker STOP, HOLD, and park are respected.
A supervisor drain leaves no persistent maintenance marker, so a fleet with
enabled workers that stays drained still produces an outage. If the lead is
down, the ticket waits for normal pickup when it returns. The watchdog
does not restart workers or send off-machine notifications.

After 10 minutes without pickup of the same launchable head ticket by an
otherwise free worker, the lead gets an idle-queue ticket identifying it.
Work supplies eligibility, including delivery scope, prerequisites, dates,
holds, second eyes and workflow entry. The watchdog uses the worker's routing
and excludes active launches and the lead's own queue. Each continuous
episode produces one wake. To adjust the delays, set `watch_outage_seconds`
or `watch_idle_seconds` to positive integers under `[global]`.

Check `rev service status` for the job definition. Read
`<REV_HOME>/state/supervisor/watch.json` for its last observation, unreadable
scopes, and wake ticket receipts. It remains readable with the supervisor
down. macOS logs errors in `watch.log` in that directory. On Linux use the
journal for the watchdog's user service.

## Recover a silent session

Runtime ends a supervised session after 30 minutes without a model or tool
event. This is a gap between events, not a limit on the total time a session
can run. Codex emits item events and Claude streams messages and tool progress.
A long tool or model call may go quiet until it returns. The default gives
calls that take up to 20 minutes another 10 minutes of margin. If this
installation intentionally runs longer silent calls, set
`session_inactivity_seconds` under `[global]` in the roster, then reload
the workers. Raw stdout noise, stderr and provider startup do not reset the
clock.

Runtime sends TERM, then KILL after one second if needed. Once the session
group is confirmed absent, Runtime releases the current ordinary pool claim
with a Work note and leaves the ticket reserved to its seat. A replacement
session can pick it up under a fresh claim, subject to the normal failure cap
and stop controls. Workflow-bound and self-claimed work keep their existing
resume rules. Unproved group absence holds the launch for recovery, and a
Claude API allocation with unreported usage still requires reconciliation.

Read the effective limit in `session_inactivity_seconds` and the last
timeout per worker in `loops[].last_session_inactivity` in Runtime's
`/health.json` or `/api/v1/runtime`. The last timeout includes the launch
ID, any claimed ticket, group-absence confirmation and what happened to
the claim. It remains visible after the next launch.

## Upgrading from v0.12.1 to v1.0.0

This is a compatibility change, even for an installation that enables none of
this release's new optional services. Read the version's [changelog](CHANGELOG.md)
and refresh MCP clients so their Roadmap schemas use the seven new status values.
Update scripts that send old status names, and add `--ticket <record-id>` to
automated `helmo release upgrade`, `rollback` and `activate` calls. Existing
service identities, ports and entry-point paths are unchanged.

Stop writers and back up both stores, the roster, control state and release
selection before the first command from the new release opens the installation.
Stage and verify the new release independently, as described above. Copy its
`packages/runtime/MIGRATION.json` beside `RELEASE.json`; do not carry the previous
release's compatibility declaration forward.

The Roadmap schema additions are automatic on open, but converting historical
rows to the new vocabulary is optional and explicit. The new code reads old
rows and events. To inspect the conversion with the installation's normal target
and actor environment, run `node packages/roadmap/dist/migrate.js r46` from the
staged checkout. Supply `--judgments <path>` for archived rows whose outcome
only that installation can determine; inspect the plan before using `--apply`.
No other installation's judgments belong in that file.

A code-only downgrade to v0.12.1 is not supported after new Roadmap writes:
that version does not understand the new statuses and events. The declaration
conservatively blocks automatic rollback as soon as this release is selected.
To recover, stop all writers, preserve the post-upgrade stores for reconciliation,
restore a coherent pre-upgrade backup with its code, roster, controls and selection,
then verify the installation before restarting work. This recovery does not
retain post-backup writes automatically. Optional provider and delivery-scope
settings also belong to the matching roster and store backup.

## Upgrading from v1.0.0 to v2.0.0

This is a compatibility change on the read surface, and most of the work is in
the clients rather than in the installation. Read the version's
[v4 changelog](https://github.com/arthurcoulston/helmo/blob/v5.0.0/CHANGELOG.md) breaking section first, then:

- **Refresh MCP clients.** `helmo_get_ticket` takes four new paging arguments
  and returns `history_reading` and `state_reading`; a client holding the old
  schema still works but cannot ask for a second page.
- **Fix anything that assumed a whole record.** A caller that treated a
  ticket's `events` as the complete log, or its `body` as the whole
  description, now reads one page — and the log pages newest first where it
  used to come oldest first. Walk `next_cursor` to null for the whole of
  either; the two tables in [COMPATIBILITY.md](COMPATIBILITY.md) say what an
  unchanged caller still gets, field by field.
- **Check what your loops call.** A server bound to a `rev:<seat>` session no
  longer lists or accepts `helmo_answer_ticket` or `helmo_set_workstream`. A
  loop that was calling either wants `helmo_withdraw_human_return`, or a note
  and a `not_before`, instead. Attended sessions, orchestrators, the operator
  and remote callers are unaffected.
- **Check what passes `--session`.** `rev session-spec --session rev:<seat>`
  now exits 1 naming what to sign as, where it used to warn and compose the
  session anyway.
- **Decide about the host memory channel before you adopt.** Every launched
  session carries `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, set by the launcher over
  whatever the environment said, for every runtime and with no per-seat
  opt-out. An installation that wants that channel open to its agents should
  stay on v1.0.0.
- **Scripts that read the HTTP documents.** `/api/v1/work` and
  `/api/v1/overview` no longer carry every ticket, and `?whole=1` serves the
  closed archive 200 rows at a time. The detail route
  `/api/v1/work/tickets/H-n` is where a single ticket still lives, bounded the
  same way as the tool.

Back up both stores, the roster, control state and release selection before the
first command from the new release opens the installation, as for any upgrade.
Stage and verify the new release independently, as described above. Copy its
`packages/runtime/MIGRATION.json` beside `RELEASE.json`; do not carry the
previous release's compatibility declaration forward.

The schema work is two additive nullable columns, applied on open: `brief` on
Work's tickets and `readiness_basis` on Roadmap's projects. Nothing is
back-filled — every existing ticket reads `brief: null` with the body as its
authority, and a project reshaped before this release records no basis rather
than claiming one.

**A code-only rollback to v1.0.0 is supported**, which is the difference
between this boundary and the 1.0 one, and it was measured rather than reasoned
from the absence of a destructive migration: the v1.0.0 build was run over a
store this release had written. It reads the ticket without refusing; the new
`brief` column comes back through its ticket read as the raw stored text, which
nothing in that build keys on; a completion carrying the owner's own assurance
projects as `pending` / `missing_verdict` with the completion itself present —
the reading that gap had before the state existed, so a publication gate on the
old build holds such an offer again rather than misreading it, and
`acceptance-check` exits 1 there as it does here; and that build's own writes to
the same ticket leave the brief intact. Rolling back also returns the two
withheld tools to an unattended loop, returns `session-spec` to warning, and
stops the launcher setting `CLAUDE_CODE_DISABLE_AUTO_MEMORY`. Select the
retained release, restore the entry-point pins and activate it; preserve the
post-upgrade stores either way, because a rollback is not a reason to discard
what the new version wrote.

## Upgrade to v5.11.1

Follow [Upgrading](#upgrading). Refresh the role composition to use the
team and Prime cores from the new release while keeping the installation’s
local overlay. The store schemas and Runtime migration declaration are
unchanged.

## Upgrade to v5.11.0

Follow [Upgrading](#upgrading) with a stopped backup and the existing homes.
Work creates the Functions tables on open. Existing tickets and recurring
templates need no conversion or setup. Open Functions in the dashboard or
use the Work MCP tools to record the first function. The shipped recovery
declaration is unchanged.

## Upgrade to v5.10.1

Stop the old writers, back up both stores and Runtime state together, and
select the verified release set as described below. Work and Roadmap schemas
and the Runtime migration declaration are unchanged from v5.10.0. Keep the
existing Runtime home, role composition, and local overlay.

## Upgrade to v5.10.0

Stop the old writers, back up both stores and Runtime state together, and
select the verified release set as described below. Work adds two indexes
when it opens the existing store. There is no record backfill. Run Work,
Roadmap and Runtime from the same release before starting a meeting. Older
writers do not honor meeting marks, so recover with the coherent stopped
backup rather than switching code over an active mark.

Refresh the installed role composition without replacing the local overlay.
Read [Meetings with the principal](agents/meeting/README.md) to bind Start and
Close to your chat, or ask the seat to follow those shipped files by path.
Keep the Runtime home and any seat-memory directory overrides so the
existing corrections carry forward.

## Which versions go together, and what a migration cannot undo

**A version here is one commit, not an npm version.** Package manifests carry
the product's declared version, while release identity is the directory name
plus the one Helmo commit in `RELEASE.json`. Two builds of the same version are
different releases if they came from different commits, and the product says so.

**The rule the product enforces.** A new release is valid when `RELEASE.json`
names exactly one `helmo` commit and Work, Roadmap, and Runtime each have a
`dist` holding JavaScript whose `BUILD.json` stamp names *exactly* that commit,
built from a clean tree. A dirty package is refused — a build stamp
records a dirty tree rather than refusing it, which is right for a build and not
enough for a release, because the manifest's commit would not identify the bytes.
Every fault in a set is reported at once, so a bad set is fixed in one pass
instead of three rebuilds.

A manifest with a subset, an extra component, or both unified and legacy names
is refused rather than guessed. The exact historical three-component shape is
the sole compatibility exception, and each of those components is still
verified under its original commit.

**What a refusal looks like.** Every fault, named, with the repair, and nothing
written:

```
$ rev release upgrade /srv/releases/2026.09-1
installation: acme.rev (/srv/acme/rev)
/srv/releases/2026.09-1 is not a release set this installation can run:
  - /srv/releases/2026.09-1/MIGRATION.json is missing or unreadable (ENOENT: no such file or
    directory). A release states its data compatibility and its rollback limit before it can be
    selected, because after the upgrade is too late: {"data_compatibility":"compatible",
    "rollback":{"supported":true}}, or "one_way" with {"supported":false,"limit":"<what cannot
    be recovered, and how to>"}
  - Runtime is built from 999999999999 but the manifest names aaaaaaaaaaaa — this set is mixed
  - /srv/releases/2026.10-2/helmo/packages/work/dist holds no JavaScript — Work is not built in this release
  - Roadmap was built from a dirty tree, so commit aaaaaaaaaaaa does not identify the bytes
    in /srv/releases/2026.10-2/helmo/packages/roadmap/dist — rebuild it from a clean checkout
```

That is one command reporting four separate faults, and it exits non-zero with
the installation still on the release it was running. The same check stands in
front of every entry point: a set that goes incoherent later refuses each
product with `incoherent release set: <product>: ...`, and `rev release status`
answers `INCOHERENT` with the same list, because that is what an operator runs
to find out. This is a property you can test rather than a promise: break one
component's stamp, and the mismatch is named in the output of `rev release
status` and of every command in the installation.

**This release's set.** The Helmo commit is fixed when the version is cut. A
consumer checks `RELEASE.json` against the released tag; all three package
stamps must name that same commit.

**There is no upstream release id to check against**, and that is not an
omission. A release's id is its directory's name, you assemble that directory
from builds you make, so nothing published here can fix it — name it whatever
your installations should report being on (`2026.09-1` is the shape these
examples use). What identifies the set is the three commits above, and the
release directory's own `RELEASE.json` is the authority every entry point
reads: if yours names other commits, you have assembled a different set.

The document cannot embed its own commit: that value does not exist until after
the file is committed. The released tag resolves to exactly one commit, and
`RELEASE.json` records that sha, which is the value every entry point checks.

**`MIGRATION.json` is required**, and it is authored rather than generated,
because it is a claim about consequences no build step can compute:

```json
{ "data_compatibility": "compatible", "rollback": { "supported": true } }
```

or, for a release whose data the older code cannot read:

```json
{ "data_compatibility": "one_way",
  "rollback": { "supported": false,
                "limit": "<what cannot be recovered, and how to recover from a backup>" } }
```

A release that has not declared this **cannot be selected at all** — after the
upgrade is too late to ask. The declaration is copied *into* the selection when
the release is selected, so a rollback can be refused in the limit's own words
with the release directory long gone. A `one_way` release that also claims
rollback is supported is refused as self-contradictory — `MIGRATION.json
declares a one-way data migration and also says rollback is supported — one of
those is wrong, and an operator would find out which by losing data` — because
an operator would otherwise learn which half was wrong by losing data.

You are told the limit **before** the pointer moves, not when you try to go
back. An upgrade into a one-way release prints its declaration as it selects it,
and a later `rev release rollback` refuses in those same words and exits 1:

```
$ rev release rollback
refusing to roll back out of 2026.10-1: it declares a one-way data migration.
  <the limit this release declared>
Rolling the pointer back to 2026.09-1 would leave 2026.10-1's data in front of
code that cannot read it. Recover from a pre-upgrade backup as above, then
select the older release.
```

**This release's declaration ships inside Helmo.** `MIGRATION.json` in the
Runtime package is this release's own until the root product document replaces
it, authored at the cut;
copy it into the release directory beside `RELEASE.json`. It is upstream's claim
about consequences and not yours to write, and it deliberately carries no
`release` field — a declaration that names an id is refused in any directory with
a different name (`MIGRATION.json declares release 'v0.1.0' but sits in
'2026.09-1' — it describes some other release's migration`), and the name is
yours. Read it before you upgrade — `rev release status` reads the
`data compatibility` line back to you afterwards, though not `notes`, which is
for a reader of the file — and treat `one_way` as meaning the backup below is
your only way back.

**Opening a Helmo-family store migrates it.** Helmo and the roadmap migrate
their store on open, so the *first command of the new release aimed at an
installation* is what migrates that installation's records — not the pointer
move, which touches one file. Two consequences:

- Take your backup before you run anything from the new release against the
  installation, not merely before `rev release upgrade`.
- This is why `--installation` is resolved and asserted *before* the store is
  opened: a command aimed at the wrong installation would otherwise have
  already written to it by the time it refused.

## Upgrading from v5.0.0 to v5.5.0

Version 5.5 adds Work backup, Work and Roadmap restore into fresh locations,
and a local friction draft. It does not change either store schema or the
Runtime migration declaration. Build and stage the new release as described
in [Installing a selected release](#installing-a-selected-release). With all
writers stopped, use its recovery binary to capture the old installation
as described below. Follow [Upgrading](#upgrading) to repoint the launchers,
select the new release and start the services. Check the running build and
read representative records before resuming work. To return to the old
release using the saved recovery point, follow the clean restore below
rather than editing the selection over active stores.

## Upgrading to v5.8.0

Follow [Upgrading](#upgrading) with the existing Runtime home and a stopped
backup of both stores before any new binaries open them. Direction and review
records are optional. Work and Roadmap retain their existing statuses and
published tool names. Do not run older writers over the new records.

To enable initiative review, add `lead_seat = "prime"` under `[global]` in the
existing roster, using the actual seat name with one configured worker. Start
the supervisor with the same explicitly configured Roadmap used by Work
(through delivery scope, the installation binding, or the Roadmap environment).
When the last open Work on an Active initiative closes, the supervisor records
one assignment for that lead. A stopped lead is not started by this feature.
The assignment begins with the current `direction_understanding`. If this is
absent, the lead can record it with `roadmap_record_direction`. Operators can
still move initiatives without review. If the roster omits `lead_seat`,
there is no automatic initiative review.

## Back up and restore a stopped installation

Use the recovery commands from v5.5 or newer. If the selected release is
older, stage the new release first and use its `helmo` binary for the backup.
These recovery commands take explicit paths and check the stored identity
without opening either application's migrating store. They do not switch the
selected release, start a service or modify the original records.

### Capture one recovery point

1. Stop Rev with `helmo run stop` and verify it is down with
   `helmo run status`. Stop every other writer, including Work and Roadmap
   MCP servers, integrations and independently supervised processes. Keep
   writers stopped until both backup commands and the Runtime copy finish.
   Each SQLite backup includes committed WAL data. The stopped window, not
   two separate online snapshots, makes this a single installation recovery
   point.
2. Identify the exact Work DB and Roadmap home from the installation's
   configuration or binding deed. Use each database's stored installation
   name, ordinarily the same name in both. For legacy Work without a stored
   identity, use `--unbound` in place of `--installation "$work_id"` on both
   Work commands. That asserts the absence of an identity, not a match to
   any identity. `helmo roadmap identity --source-home <absolute-home>`
   reports Roadmap's stored name when no SQLite sidecars remain.
3. Create a private backup root on storage that will survive the incident.
   It must be an owner-owned 0700 directory, and each output directory must
   be a new direct child. The examples use absolute paths. Set `work_db`,
   `roadmap_home`, `work_id`, `roadmap_id`, `backup` and `destination` for
   your installation.

   ```bash
   umask 077
   mkdir -m 700 "$backup"
   helmo work backup --source-db "$work_db" --installation "$work_id" \
     --output-root "$backup" --output-dir "$backup/work"
   helmo roadmap backup --source-home "$roadmap_home" --installation "$roadmap_id" \
     --output-root "$backup" --output-dir "$backup/roadmap"
   cp -pR "$REV_HOME" "$backup/runtime"
   cp -p "$INSTALLATION_RELEASE" "$backup/release.json"
   ```

   Keep the commands' JSON receipts with the backup. Each reports identity,
   file, SHA-256, size and representative table counts. Retain
   `work/work-backup.db` and `roadmap/roadmap-backup.db`. These are standalone
   SQLite backup images, not copies of a live `.db` file with its WAL left
   behind. `helmo roadmap validate` still makes an isolated check copy
   rather than restoring an installation.
4. Retain the binding deed when used, any logs and configuration outside
   Runtime's home, and the exact selected release or a way to obtain it
   byte-for-byte. Record which service and connector launchers need
   reinstalling or repointing. Keep credentials in their existing protected
   separate store so you can re-supply them. Runtime's home includes the
   roster, controls, state, launcher and logs stored there. The database
   commands do not capture those files, external logs, service definitions,
   release binaries or credentials.

### Restore into a new location

Stop and preserve the affected installation and its stores for reconciliation.
Do not restore over them. Stage the exact release selected at the backup point,
as indicated by the saved selection and its component commits. Use that
release's code to *run* the restored installation, even if the restore
commands come from a newer release.

```bash
umask 077
mkdir -m 700 "$destination"
helmo work restore --backup "$backup/work/work-backup.db" --installation "$work_id" \
  --output-root "$destination" --output-dir "$destination/work"
helmo roadmap restore --backup "$backup/roadmap/roadmap-backup.db" --installation "$roadmap_id" \
  --output-root "$destination" --output-dir "$destination/roadmap"
cp -pR "$backup/runtime" "$destination/runtime"
cp -p "$backup/release.json" "$destination/release.json"
```

The commands validate integrity, schema and identity before making
`work/helmo.db` or `roadmap/roadmap.db` available. Compare each SHA-256 with its
backup receipt **before opening either store**. An existing output directory
is refused even if empty. After a failure, leave the failed directory aside
and retry into a different unused path.

1. Point `HELMO_HOME`, `ROADMAP_HOME`, `REV_HOME` and
   `INSTALLATION_RELEASE` to the restored homes and selection. If you pin
   `HELMO_DB` or `ROADMAP_DB`, use the new database paths. Keep the same
   logical installation name so previously qualified records still resolve.
   Repoint absolute paths in the roster and external launchers. If the
   release directory moved, update its path in the selection without changing
   its release ID or commits.
2. If the installation requires a binding deed, restore it at the new address
   and repoint its Work, Roadmap and control paths. The deed's `release` is the
   selected **release ID**, not the path to the selection file. Keep the
   original installation and service identity. See
   [the installation deed fields](#one-installation-needs-nothing-here) for the schema.
3. Before resuming work, run `helmo release status`, read known tickets and
   their links through Work, and read known projects through Roadmap using
   qualified references. Reinstall the external service with
   `helmo service install` where used, then check `helmo service status` for
   the **running** build, not only the selected one. Restore external logs
   separately if retained. Re-supply credentials, then exercise the actual
   credential-dependent read or operation.

Everything written after the stopped backup point remains outside the restored
installation. Reconcile it from the preserved source rather than copying rows
by ID. If you only have a legacy filesystem backup, the database and its
recorded sidecars must be restored together under the release that wrote them.
The new restore commands take standalone Helmo recovery images, not those
legacy sidecar sets.

## Upgrading

```bash
rev release upgrade /srv/releases/2026.09-2
```

- **The whole set is verified before the pointer moves.** An unverifiable
  component refuses the upgrade while the installation is still running the
  release it was running. The failure being designed out is the one where the
  pointer moves and the *next process to start* is what discovers the set is
  incoherent.
- **The replacement is atomic and durable**: a temp file in the same directory,
  `fsync`, `rename`, then `fsync` on the directory — without that last step the
  bytes are durable and the name pointing at them is not. A reader sees the old
  selection or the new one, never half of either.
- **The selection it replaces is retained whole inside the new one**, so going
  back needs nothing fetched or rebuilt. It is retained inside rather than
  beside, because one rename must move both or neither.
- Running it twice is not an error: an upgrade to the release already selected
  writes nothing and says so.
- **It restarts nothing.** A running process keeps the code it loaded. Complete
  the selection with `rev release activate`: that is the recovery-capable path
  that records the attempt, requests the bounded drain and verifies the
  replacement. An ordinary `rev redeploy` or `rev service start` from the
  outgoing release is not an activation procedure.

**If your service definition predates the launcher.** A service definition is
written once and nothing rewrites it, so the program path it carries is frozen
at install time. A definition installed by an older version of Rev names a
`cli.js` *inside* a release directory — which means a restart after an upgrade
would bring back the release the installation has just left, and refuse to run.
`rev release upgrade` and `rev release rollback` detect that definition and warn
where the promise is made, rather than leaving it to a service manager's log.
The fix is one command: `rev service install` again, which writes the launcher
and repoints the definition at it.

## Rolling back

```bash
rev release rollback
```

Rollback is a pointer move, not a reinstall: it restores the selection retained
inside the current one, which is the same atomic write in the other direction.
What it can reach is therefore exactly **one step back**, from what the last
upgrade retained. It refuses, rather than leaving the installation worse than it
is, when:

- the current release declared a **one-way** migration — the refusal quotes the
  release's own `rollback.limit`, because rolling the pointer back would leave
  the new data in front of code that cannot read it;
- the selection retains **nothing** (it was selected directly rather than
  upgraded into) — point at the release you want with `rev release upgrade`
  instead;
- the selection was made **before its migration declaration was recorded**, so
  nothing can say whether going back is safe — re-select the current release
  with `rev release upgrade <its directory>`, which records the declaration, and
  the rollback becomes answerable;
- the retained release's **directory has been rebuilt**. A directory rebuilt
  under the same name is a different set wearing the old one's label, and the
  refusal names the component and both commits.

Recovering from a one-way release means restoring the pre-upgrade backup (the
procedure is under *Which versions go together*) and then selecting the older
release. That is why a release states its limit before
it can be selected.

## When the selection breaks

A half-written or hand-edited selection is not a transient state; it is an
installation that cannot run. All three products refuse with `incoherent release
set`, naming the product and what is wrong.

Two families are **exempt from that check**, and have to be: they are the only
two ways out, so gating them on the selection being sound would put the escape
behind the fault. Everything else in the installation refuses, in lines naming
both of these.

- `rev release status` reports the incoherence as lines instead of throwing —
  `release: UNREADABLE — …`, or `INCOHERENT` with every fault listed — because
  it is what an operator runs to find out what broke.
- `rev release upgrade <dir>` repairs it, and says plainly that nothing was
  retained to roll back to, rather than leaving you to discover that later.
- `rev install remove` is the other way out, for an installation you want gone
  rather than repaired. It prints its plan and takes nothing without
  `--confirm`, the same as always, and the unreadable selection file is one of
  the things it removes.

So a broken selection is a choice of two, not a dead end: repair it, or remove
the installation. Neither needs a hand `rm -rf`, and reaching for one is how a
shell carrying the wrong `REV_HOME` deletes the neighbour.

## Every entry point to review and repoint

A manifest alone is not a complete install. Selecting a release tells the *next*
start of each entry point which code to load; it does not go and find the entry
points for you. Pinning one and believing the installation isolated is how an
upstream rebuild reaches an installation nobody upgraded — so after selecting a
release, walk every path any part of your setup names.

That walk is its own document, because it is a checklist you work down with a
shell open rather than something you read once:
**[ENTRY-POINTS.md](ENTRY-POINTS.md)**. It covers Rev's roster, `REV_CLI`, the
service definition and the dashboard; Helmo's three binaries and the roadmap's
two; the `HELMO_HOME`/`HELMO_DB` and `ROADMAP_HOME`/`ROADMAP_DB` pairs; and the
paths you wrote yourself, which nothing in the release knows about.

It also covers verifying rather than trusting. The products answer the question
themselves — the `installation:` line on Rev's read surfaces and mutation
confirmations, the `installation` field inside every Helmo CLI result and error,
the startup line on the MCP servers and views, and the *running* build rather
than the configured one in `rev status`, `rev service status` and
`/health.json`. A process that stayed up across an upgrade is the one whose
answer changes, and `STALE` is what it says.

## Removing one installation

Two different removals, deliberately two different verbs:

```bash
rev service uninstall      # takes the service definition; every record stays
rev install remove         # prints what would go, removes nothing
rev install remove --confirm   # the one command that deletes an installation's records
```

`rev install remove` is **not** a flag on `rev service uninstall`, because the
difference between keeping and deleting every record must not be a word someone
can miss.

- **The plan is printed first and `--confirm` is a separate act.** Without it
  the command writes nothing and exits 0 — which is also the way to find out
  what an installation actually owns.
- **The boundary is the directories this installation owns** — for a home named
  the conventional way, `~/.rev-b` and the Helmo family's homes beside it
  carrying the same suffix, `~/.helmo-b` and `~/.helmo-roadmap-b`. Inside them,
  the removal takes Rev's home (controls, roster, state, service launcher), the
  Helmo store the roster names, the roadmap store `ROADMAP_DB`/`ROADMAP_HOME`
  names, and the selection file — each with its SQLite `-wal`/`-shm` sidecars
  beside it, since a database without its write-ahead log is not the records.
  Those names are unique among siblings by construction, the same fact the
  installation's identity rests on, so a neighbour's home is never one of them.
  The reserved `roadmap` suffixes are the exception to pairing a Helmo home:
  removal of `.rev-roadmap*` does not claim the `.helmo-roadmap*` name that is
  already another installation's roadmap home.
  The plan prints the boundary it used, so you can read it before you confirm.
- **A path in none of those directories is reported as left in place, with the
  reason, and never followed.** A shell carrying this installation's `REV_HOME`
  and a neighbour's `HELMO_DB` is precisely the case this exists for, and the
  neighbour's store survives it — including the case that made this a set of
  named directories rather than one enclosing one: `cp -a ~/.rev ~/.rev-b`
  brings `roster.toml` and its `helmo_db = ~/.helmo/helmo.db` along, so the
  second installation names the first one's records. Whether a path belongs to
  this installation is decided before the file is looked for: a store nothing
  has opened yet reads the same as one this installation owns.
- **Put the selection file inside the Rev home** (`~/.rev-b/release.json`, as
  above). One in the directory the homes share is not this installation's to
  delete — under this layout that directory is your account home, where a
  neighbour's `release.json` looks identical — so it is named in the plan as
  left in place and is yours to remove by hand.
- **A home named outside the convention** — anything but `.rev` or
  `.rev-<suffix>` — has nothing to pair with, so its boundary is the directory
  it sits in, and that holds only as far as that directory is one
  installation's. `/srv/installs/alpha/.rev` beside `/srv/installs/alpha/.helmo`
  is the layout that means; two differently named homes in one directory are
  not, and want the convention instead.
- **A product this installation names no store for gets no default assumed** —
  the default store is the shared one, and it is reported as left in place.
- **The refusals are ordered, and each names the command that clears it.** A
  standing service definition blocks the removal (`rev service uninstall`
  first, or a service manager keeps bringing back a supervisor whose home this
  deleted); a live supervisor blocks it (`rev stop` first — it writes state back
  into a home being removed); a `REV_HOME` that resolves to a directory
  containing the account's own home directory is refused outright.
- **Release directories are never touched.** A release is shared between
  installations, and `rev release` is what a version change goes through.

There is no undo, and no other command brings these back.

## What one installation's operations do not do to another

The whole point of the above is a boundary you can rely on rather than
remember. Installing, starting, restarting, upgrading, failing an upgrade,
rolling back, uninstalling a service and removing an installation's records all
address exactly one identity: the other installation's store, controls, files,
service definition, selection and loaded code are byte-for-byte what they were,
and its own records still answer. A shared explicit `REV_LABEL` makes a restart
refuse *before* the service manager is asked anything, naming both homes and the
way out. An interrupted release change recovers one coherent selection.

Those are not aspirations; each is an acceptance case run against two
disposable installations under one account, with the same home basenames, reused
seat names and record ids, and a shell given deliberately conflicting inherited
settings. The evidence a reviewer can check ships with the release notes.

## Upgrading from v3.0.0 to v4.0.0

New ticket Hold writes are refused through Work, MCP and CLI. Legacy clients
receive an explicit refusal; capacity_hold: null remains available to dispose
an existing hold under its recorded direction. Old reasons, dependencies, dates,
human requests and STOP controls are retained. Use depends_on for real
prerequisites and obstacle for an actual impediment, owner and clearing event.
Runtime ended-claim repair replaces the old hold object with obstacle
(reason, resume_when, optional owner); the exact STOP/process/journal and
claim checks remain required. It does not resume the worker or clear STOP.

Stop old writers before selection and restart MCP servers against the new
release; older code could still create holds. The existing one-way coherent
backup/restore contract remains in force. Migration does not dispose existing
holds; the installation owner records each disposition separately.

## Upgrading from v4 to v5.0.0

v5.0.0 changes no store and no tool. It changes one default: an entry point
that is not told which installation it serves refuses instead of opening
`~/.helmo/helmo.db` or `~/.helmo-roadmap/roadmap.db`. The refusal names the
store it would have opened and the variable to set, and nothing is opened,
created or migrated.

Before selecting v5.0.0, give every launcher of the installation a name for its
stores. That covers MCP registrations, views and the app, service plists,
scripts, the runtime roster's `helmo_db`, and the environment a supervisor
hands its sessions. An installation that lives at the defaults sets
`HELMO_HOME=~/.helmo` and `ROADMAP_HOME=~/.helmo-roadmap`, written out as
absolute paths where the launcher does not expand `~`. One that already
launches through a `HELMO_BINDING` deed, or already sets a home or store
everywhere, needs nothing. A launcher you missed fails closed with that message
and is fixed the same way. Rollback to v4 is a plain code selection.

## Upgrade to v6.0.0

Follow the [standard upgrade](#upgrading) to select the new release. Refresh
MCP clients so they discover the required `why_not_act` argument to
`helmo_return_to_human`, and update CLI callers to pass `--why-not-act`.
Supply one sentence explaining why the agent did not act on its
recommendation. Connect decision writers to the new Work entry points
before resuming them. Earlier decisions remain readable and answerable.
No Work schema change or record conversion is required.

## Upgrade to v6.3.0

Follow the [standard upgrade](#upgrading). The default Builder seat receives
two skills from the selected release. Keep installation overlays and custom
skills in the existing roster. If your installation supplied its own copies
of these two skills, remove those entries when switching to the shipped
copies, or set `delivery_skills = false` to retain your local versions.
Work and Roadmap stores need no changes.

## Upgrade to v6.2.0

Upgrade Work, Roadmap and Runtime together using the usual release command.
The direction correction tools add to unified `helmo mcp` and use the existing
Work and Roadmap event stores. Both store schemas and the migration
declaration are unchanged. Use the unified `helmo serve` initiative detail
for the correction readback and the existing `ROADMAP_LEADER` setting to bind
the lead's link writes. The [Roadmap guide](packages/roadmap/DEV.md#follow-a-correction-through-work)
describes the three tools.

## Upgrade to v6.1.0

Follow the [standard upgrade](#upgrading) with Work, Roadmap, and Runtime
from the same release. The existing fleet watcher uses `lead_seat` and
eligible named delivery lanes. Keep its service timer installed, or use
`helmo run watch` to observe one poll. The watcher needs the installation's
Roadmap configured explicitly or through its binding or Work delivery scope.

A lane with a live worker available and no approved work gives the configured
lead one assigned planning ticket. Queued approvals, pending composition,
work already underway, and Work a lane worker can start keep it quiet.
Tickets waiting on a person, a prerequisite, an obstacle, or a future date
leave room for the next initiative. A new observed gap
after work returns and clears opens a new assignment. The lead can handle the
assignment even when Ship Next is empty. It grants no authority to start a
new initiative.

Existing stores and rosters require no conversion. Keep the existing
coherent backup and recovery procedure for selected releases.
