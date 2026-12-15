The current UI is `packages/shell/src/RoadmapView.tsx`, served by the shared core UI handler in both unified and standalone readings. `src/view.ts` owns the data API, including server-ranked projects and lazy project history. The previous HTML/CSS renderer has been removed; historical styling notes below describe the superseded implementation.

# DEV — coding context for helmo-roadmap

Shared installation and qualified-reference mechanics live in `packages/core`.
Every Helmo-family surface accepts canonical `HELMO_INSTALLATION`, then legacy
`ROADMAP_LABEL`, `HELMO_LABEL`, and `REV_LABEL`; multiple set keys must carry
the same value or startup refuses.
Pinned releases accept both the historical three-component layout and C1's one
`helmo` checkout, where this product lives at `packages/roadmap`.

**Stage: MVP** (recorded in the R-11/R-5 completion pass, H-916). Publication
readiness is a separate obligation: the privacy/history, disclosure and cold
setup gates apply before release even while this remains MVP. No 1.0 or Scale
promotion is implied. `README.md` names the current floor and prerequisites.

The layer above the ticket: Helmo records work being done, this records work
worth doing — parked, shaped, ranked, declared go. Product intent and the
full design: `PRODUCT.md`; the charter template ships with the product
(`CHARTER-TEMPLATE.md`). Built as a sibling of Helmo in Helmo's idiom:
append-only event log, materialized state, `.immediate()` write transactions
(same H-134 trap), the H-71 markup gate, actor provenance on every write.

## Architecture (src/)

- `store.ts` — SQLite store (better-sqlite3): projects, deps, claims,
  citations, objectives, bets, all materialized from an append-only event
  log (`rebuild()` is the invariant, tests enforce it — every side effect
  of a write lives in an apply* function, or replay silently diverges).
  Explicitly named installations claim `meta.installation_name` atomically
  with their first event. Every writer, including a derived one, must match
  that claim; the path-derived `dev.roadmap[.*]` name and shared `dev.rev[.*]`
  name are aliases only when the resolved home derives that exact pair. Other
  names refuse; reads remain available. Derived-only stores do not claim a
  durable name, preserving single-install use.
  The seven statuses (R-46, H-2953; `types.ts` carries the reasoning):
  Proposed · Planned · Active · Monitoring · Completed · Paused · Canceled.
  One value answers one question — how refined an idea is, is `readiness`;
  whether a delivery is in trouble is `health`; whether a finished row is
  drawn is the `archived` flag, which is the one field a Canceled project
  still accepts. Derived rank: facts set the tier (Active 0 · Planned 1 ·
  shaped 2 · blocked 3 · raw or Paused 4), judgments order within it (best
  cited objective rank, latest value claim, effort), every rank carries a
  one-line explanation; the shipped, completed and canceled families are off
  the ranked list. Inactivity is checked BEFORE blocked-ness in that tiering,
  or a blocker floats a raw idea above the prerequisite it waits on (H-441).
  Rules the store enforces, not just the docs: judgments never land without a
  reason; shaped readiness needs an agent other than the last description
  shaper, or that shaper's own verdict carrying the human's recorded direction
  (the human is never gated; retitling is not shaping); Planned — the
  go — only via `setShipNext` with `decided_by`, several may hold the work
  phase and the returned count is the resistance signal; Active is reachable
  only from a recorded go or a pause of one, and Monitoring/Completed only
  from Active or within that family, so no agent starts or ships what the
  human never declared go on (a human-kind actor passes that gate — the write
  is itself the authorization — while Planned stays `setShipNext`-only even
  for them, because that call is what records the go); Canceled is the one terminal status and is permanent; actuals
  are absolute rollups recorded from Helmo's meter, never deltas.
  **Both vocabularies live in one store.** Events are never rewritten, so
  pre-R-46 words (`parked`, `shaping`, `ready`, `ship_next`,
  `shipped_watching`, `shipped_stable`, `archived`, and the pre-v2
  `shipping`/`shipped`/`abandoned`) stay on rows `roadmap-migrate r46` has
  not yet written and in the log forever. `statusReading` is how every gate,
  tier and listing reads them — never off the raw column — and the SQL family
  filters (`CLOSED_SQL`, `SHIPPED_SQL`, `AUTHORIZED_SQL`) are generated from
  it. `setShipNext` puts its status in the event payload so a pre-R-46 go,
  which carries none, still replays to `ship_next`; `applyCreated`'s `parked`
  fallback is replay fidelity for the same reason. Pre-v2 `demoted` payloads
  still replay too — never strip that handling.
  `updateProject` takes an optional `if_revision` and compares it inside its
  own write transaction; `projectSnapshot` is the read that token comes from,
  and is one transaction for the same reason — see below.
  `recordReadinessVerdict` is the path to shaped readiness; it
  materializes the readiness field rather than changing project status. Its
  append-only verdict set is anchored to the latest non-verdict project event,
  so several reviewers can judge identical state without staling one another;
  any other write starts a new round. Each reviewer's latest verdict is their
  own correction, any FAIL governs, and PASS+FAIL is surfaced as contested.
  Optional `operator_direction` ({decided_by, source, quote}, every field
  required once the key is present) lets the last shaper record their own
  verdict under a go the human already gave — see "An owner verdict" below.
  The basis rides in the verdict payload, so a pre-existing verdict reads
  `independent` because the gate allowed nothing else when it was written;
  `readiness_basis` on the row is the same fact projected for every surface
  that reads the word off the row, and `setShipNext` copies it into the go
  payload (absent on a row whose refinement predates the column — nothing
  knows what that stood on, and inventing `independent` would be a claim).
  `recordHealth` is the separate explained judgment path for On track, At risk,
  or Off track; the event log and rebuild own both the value and its reason.
  Explicit objective and bet ids accept only safe integer `OBJ-n` / `BET-n`
  suffixes. There is no supported delete or repair command; an installation
  already containing an unsafe id needs an operator to repair its SQLite store
  before that prefix can mint again.
- `tools.ts` — the 12-tool MCP surface, descriptions are
  guidance-as-deployed (Helmo's rule). v1 postures baked into them:
  the go is FYI to the fleet, not tasking; the charter is derived from
  the human's document, never authored here. Every argument schema is a
  strict Zod object: undeclared keys refuse during MCP validation before the
  handler, including on reads, so a misspelled filter cannot become an
  unfiltered read and a guessed write field cannot become a silent no-op.
  `test/tools-surface.test.ts` checks the behavior and the complete advertised
  surface; a new tool left on the SDK's raw-shape default fails that test.
- `install.ts` — which installation this process is (H-2472), the sibling of
  helmo:src/install.ts. Both entry points resolve the store here rather than
  each reading `ROADMAP_DB` on its own, so they cannot disagree about the
  target. `ROADMAP_HOME` names the installation and `ROADMAP_DB` names its
  store; either one alone determines the other, so every existing caller keeps
  working. Both set and disagreeing is refused BEFORE the store is opened,
  naming both candidates. The installation's NAME is shared rather than
  invented here — `ROADMAP_LABEL`, then `HELMO_LABEL` for the same reason this
  honours `HELMO_ACTOR`, then the supervisor's `REV_LABEL` (rev:src/service.ts,
  H-2452), then derived from the roadmap's own home, keyed on the password
  database rather than on a `$HOME` the installation itself could have written.
  One installation, one name, whichever of the three products you ask.
  A pinned installation sets `INSTALLATION_RELEASE` to its `ADOPTED.json`;
  both entry points verify the complete three-product commit set against its
  `RELEASE.json` and refuse unless this code is the selected Roadmap directory.
  H-2474 adds the naming discipline on top: each entry point prints
  `installationLine()` at startup (the MCP server on STDERR — stdout is the
  protocol channel), and `--installation <name|home|db>` on either entry point's
  argv ASSERTS that target. It cannot redirect: a value disagreeing with the
  environment refuses before the store is opened, naming both candidates, and
  `ROADMAP_HOME`/`ROADMAP_DB` remain the only things that move the target. A
  bare `--installation` refuses rather than reading as absent.
- `reference.ts` — the record reference that says which installation minted it
  (H-2506), the sibling of `helmo:src/reference.ts` and deliberately the same
  spelling: `R-4@dev.roadmap`, split at the FIRST `@`, qualifier in any of the
  three forms `--installation` takes. Both directions matter and the inbound one
  is load-bearing — `tools.ts` resolves every incoming `project_id`,
  `objective_id` and dep endpoint through `localRecordRef` BEFORE it reaches the
  store, so a reference carried in from another installation refuses having read
  and written nothing, instead of resolving against this store's unrelated
  record of the same name. A bare id keeps working everywhere. The identity it
  is checked against is `store.installationTarget()`, not the `install` argument
  `buildServer` was handed: a surface cannot qualify with one identity while
  serving another's records. Until H-2506 this half did not exist and the
  advertised form was `<installation>:<id>` — a second idiom for the same thing
  that no installation, not even the minting one, would accept back.
- `build.ts` — the build this process actually loaded (H-2491). Long-lived
  surfaces snapshot their own compiled directory before serving and compare it
  afresh on every report. A rebuild beneath them is `stale`; source runs and
  unreadable code are `unverifiable`; the named commit is always the loaded
  one. `postbuild` writes `dist/BUILD.json`, and every MCP result carries the
  installation and build state. It also collects every returned project,
  objective, and bet id into `references`, pairing the bare id with its
  installation-qualified form (`<id>@<installation>`), so existing fields stay
  compatible while an agent can carry an identity that cannot cross-resolve.
- `server.ts` — Roadmap-only compatibility MCP stdio entry. The primary
  `helmo mcp` entry in Work registers this package's same tool builder beside
  Work's tools. Store at `~/.helmo-roadmap/roadmap.db`
  (`ROADMAP_HOME` or `ROADMAP_DB` overrides, and setting both to disagree is
  refused); identity from `ROADMAP_ACTOR`, falling back to
  `HELMO_ACTOR` so estates provisioned for Helmo need no second variable.
  `ROADMAP_LEADER` (H-2073, unset by default) names the installation's
  leader; `Store.pinLeader` honours it only when it equals the pinned actor's
  name, in this entry and in Work's unified entry alike. The leader skips the
  shaper-cannot-judge-its-own-readiness rule and the non-human gates into
  Active and the shipped family; Planned stays set_ship_next-only.
- `view.ts` — read-only dashboard at :4410 (`ROADMAP_VIEW_PORT`). Ship-next
  expanded on top, charter strip, everything else collapsed in derived rank
  order. No write routes at all — unlike Helmo's view there is no answer
  surface; add none.
- `recovery.ts` / `recovery-lib.ts` — operator-only `roadmap-recovery`, absent
  from MCP. `identity` requires only explicit `--source-home` and reports only
  the stored installation name by reading an owner-checked, sidecar-free main
  database into memory; it refuses WAL, SHM or rollback-journal sidecars rather
  than risk a stale identity, and creates no destination. `backup-observed`
  requires explicit `--source-home`, `--output-root`, and fresh `--output-dir`;
  it reads the stored identity and makes the online backup through one SQLite
  connection, then validates the completed image against that exact identity.
  `backup` additionally requires an explicit `--installation`; `validate` replaces source-home
  with an absolute `--backup`. Both create only a fresh 0700 run directory and
  0600 database below a canonical owner-owned root, verify identity, exact
  application schema, integrity and counts, retain failures, and never restore
  live. Backup publishes its completed private staging database through an
  atomic no-clobber link; validation streams through the exclusively created
  destination descriptor, and both refuse a replaced run directory. Permissions
  isolate OS users, not hostile processes under one login.
- `migrate.ts` / `migrate-lib.ts` — the one-shot `roadmap-migrate r46`, the
  vocabulary migration: every stored status word rewritten to the reading it
  always had, with the rule that produced it in the event note. Plan-only
  unless `--apply`, and a second run writes nothing — a row already carrying
  one of the seven is reported as `already`, not touched. It appends its own
  `updated` events through `Store.migrateR46` rather than `updateProject`,
  deliberately for EVERY row: that path checks new decisions (terminal takes
  no write, Planned only via the go, Active only from a recorded go, and any
  write resets a standing readiness verdict), and a rename is not a decision.
  The gates stay as they are for live callers. The only judgment calls are
  the shelved rows: `archived` said a row was put away and never whether it
  was finished or dropped, so those come in as `--judgments <path>`, a JSON
  object of `{"R-n": {"status": "Completed"|"Canceled", "reason": "..."}}`
  the operator writes. The product holds no row ids of its own on purpose —
  ids are minted per installation, so a table compiled in here would apply
  one estate's reasons to another installation's unrelated rows by id
  collision. An archived row with no judgment supplied is reported for a
  human call and left alone, because its stored word still reads as Canceled
  until someone decides; a judgment naming a row that is neither archived nor
  already migrated is refused rather than ignored, so a mistyped id cannot
  leave the row it meant sitting undecided under a complete-looking report.
  `rebuild()` replays the migration like any other update — the suite asserts
  that.
- `types.ts` — the vocabulary. Gates and stances are named in PRODUCT.md
  but deliberately absent from v1 behavior; leave the room, don't fill it.

## Commands

- `npm run build` (tsc → dist/), `npm test` (store suite against temp dbs).
- `npm run vendor:tokens` / `npm run vendor:avatars` refresh the vendored
  estate design tokens and crew avatar sprite; add `-- --check` to fail on
  drift instead. See below.
- View: `node dist/view.js`; restart after rebuilding.
- One-shot: `node dist/migrate.js r46` prints the per-row plan and writes
  nothing; `--apply` writes it. Identity comes from `ROADMAP_ACTOR` (or
  `HELMO_ACTOR`) as it does for the MCP server — a write this broad still
  records who made it.
- The root `AGENT-INSTALL.md` is the agent-led install path a stranger's agent follows
  (H-1386). It historically stated the two estate drift tests as expected skips; those sources now ship in core and the checks always run — if that
  pair ever changes, it changes there too, or an installer reads a skip we no
  longer ship as a failure.

## Phone width (R-11 H-1176)

Everything this page renders is store text, and project bodies carry absolute
paths, commit refs and URLs — tokens with no space to break at. One of them in
a phone-width column laid out 433px wide in a 276px box and dragged the whole
document to 505px in a 390px viewport. So `:root { overflow-wrap: anywhere; }`
sits at the top of the stylesheet, declared once rather than on each prose
selector, so the next surface that renders a body does not have to learn this.
Anything that must stay on one line says `white-space: nowrap`, which still
wins.

`npm run smoke` in the **estate** repo is what caught it, and it is the better
check — it drives this page live at 390px and 1280px in both themes, so run it
after touching this file's HTML or CSS. But it can only see the defect while
some project body happens to be carrying a long path, which is why
`test/view-wrapping.test.ts` asserts the rule against the source as well.

## Copying a reference (R-42 I12, H-2428)

the operator carries roadmap items into agent conversations by their id, so every
visible `R-`/`OBJ-`/bet id has a copy control beside it. One renderer draws
them all — `ref(id, cls)` in `view.ts`, where `cls` keeps the existing `pid`
(project) and `oid` (objective or bet) distinction — and there is no second
way to draw one. `test/view-copy-reference.test.ts` holds that by asserting no
renderer builds one by hand.

This is Helmo's control, spelled the same way on purpose; `helmo/DEV.md`
("Copying a reference") explains why `e.preventDefault()` and the
`document.execCommand` fallback are load-bearing rather than defensive. Helmo
proves the behaviour end to end in a real browser with a real clipboard. This
repo has no browser in its toolchain and is not worth buying one for, so it
asserts the shape and leans on that proof. If you change the control here,
change it there and run `npm run viewport` in helmo.

One consequence worth knowing: this page replaces `document.body` every 15
seconds, and that was harmless while nothing on it could hold focus. A copy
button can, so the refresh now skips while `document.activeElement` is not the
body — the same guard Helmo already had. Anything focusable added here depends
on it.

## Reading a title (R-42 I4, H-2476)

Project and objective titles are drawn through `title(text, cls)`, which splits
a title at the handle its writer already wrote — the first `: ` or dash — and
renders the lead at the title's weight with the remainder in `.tdetail`. This
page's 46 live titles follow that shape strongly ("Release 1A: …", "Estate CI:
every repo's tests run on push, red files a ticket").

It is presentation and nothing else. I4 asked whether comprehensible titles
need a stored human-summary field; measured across Helmo's 400 ticket titles
and this page's 46, the answer was no — the handle is already in the title. So
there is no new field and no title is rewritten, and **what renders is
byte-identical to what is stored**: the separator is kept and nothing is
clipped, so selection, find-in-page and a screen reader still get the whole
title. `test/view-title.test.ts` holds that invariant against the real rendered
page, which is why it spawns the view rather than reading the source as the
other view tests here do.

Same rule, same constants, as `helmo/src/view.ts`; `helmo/DEV.md` ("Reading a
title") carries the measurement behind the 48-character lead cap and the choice
of separators. Change it here, change it there, and run `npm run viewport` in
helmo — the spans are inert and sit inside the existing `.rtoggle` button, and
that is what keeps `nested-interactive` (H-2447) from coming back.

## Legacy visual sources

Helmo owns the legacy CSS and avatar source in `packages/core/assets/legacy`.
The embedded modules remain byte-identical in rendered content; a release
carries everything needed to render them. `npm run vendor:tokens` and
`npm run vendor:avatars` regenerate from those included sources. Drift tests
always run, including in a cold clone with no sibling checkout. Missing
sources fail instead of skipping. Explicit `ESTATE_TOKENS_CSS` and
`ESTATE_AVATARS_SVG` overrides remain development-only options.

These compatibility files do not govern the current application preset;
`UI.md` remains the component and upgrade contract. The notes below describe
the historical legacy adoption, not an external source dependency.

**What was adopted, and what was not.** `view.ts` keeps every one of its own
token names and not one of its rules changed in meaning; the aliases at the top
of `CSS` are the whole seam, so a look ratified upstream restyles this page
without it being touched. Adopted: surfaces (`--page`, `--surface`), the ink
ladder, `--hairline`, and the radius ramp (`--radius-card` / `-inner` are the
estate's `--radius` × 1 / 0.8). The middle ink is mixed from the estate's two,
since shadcn has no third step.

Status colours and the interactive `--link` blue were held back at first —
shadcn's neutral base ships no status ramp. The estate grew both of its own in
H-771, so they alias like everything else now and the dark overrides for them
are gone: the estate's ramp is themed. `--serious` moved in that swap, from
`#ec835a` (2.64:1 on white — a chart mark in the reference palette, and this
page renders it as an alarm note and a badge) to the estate's deepened light
step. Its own `--accent` is still a hover *surface*, not an interactive colour,
and the one place that `--accent` does
belong is `.prow summary:hover`, which is exactly a hover surface — and it has
to be that rather than `--surface`, because `--card` and `--background` are the
same white in the light palette, so a `--surface` hover would be no hover at
all.

Two collisions had to be resolved, because the vendored file lands on `:root`
ahead of the roadmap's own block: `--muted` and `--accent` exist in both with
*different meanings* (surface vs text; hover surface vs link). The roadmap's
are now `--ink-3` and `--link`. Its `--border` folded into `--hairline` — the
estate has one border token and the two resolved to it.

**One trap, learned the hard way here.** An alias that comes out
self-referential (`--hairline: var(--hairline)`) is *guaranteed-invalid* in
CSS: the property ends up with no value, every rule using it is dropped, and
nothing goes red — the page just quietly loses all its borders. It shipped that
way for one render and only a pixel sample caught it. `test/estate-tokens.test.ts`
now asserts no seam alias resolves to itself, in this repo and in Helmo.

## The estate crew avatars (R-11 H-714)

`src/estate-avatars.generated.ts` embeds core's `assets/legacy/crew-avatars.svg`,
vendored on the same seam and for the same reason as the tokens: a copy, not an
import, because the roadmap is published standalone. The sprite is inlined into
the page body — cross-document `<use>` is not what this page does — and drawn
with `<use href="#crew-<mark>-<kind>">`. No colour travels with it: a mark is
`currentColor` over `var(--crew-<name>)`, which the token copy already defines,
so the two vendored files interlock and neither carries a value the other owns.

**Everything here fails silently.** A `<use>` at a missing symbol draws nothing
— no console error, no failed request, 200 on the page — so the checks in
`test/estate-avatars.test.ts` are all aimed at that one shape. The vendor script
derives its index by reading the sprite rather than declaring one, refuses a
sprite with no composed symbols, and refuses a ragged one (every mark must exist
at every kind, because the view names `crew-${mark}-${kind}` from a record it
did not choose). Recognise a composed symbol by its *body* — it `<use>`s a
`#crew-frame-*` — because `crew-frame-agent` matches the id shape exactly and is
not a mark.

**Kind is read, never asserted.** `Store.actorKinds()` answers with the kind
each name last wrote under, store-wide, one query per render; an event passes
the kind it recorded itself, which is better. A name the roadmap has never seen
write renders as bare text — a new agent is not a defect.

The one place a kind is passed rather than looked up is the ship-next decider,
and that is still read from the record: `setShipNext` refuses a write with no
`decided_by` and calls it "the human who made the call", so the schema is the
source. Without it the most consequential attribution on the page would render
bare, because the operator never writes here himself — an orchestrator relays his call.

**A mark never stands without its name** (H-713 measured that ten members cannot
have ten mutually distinguishable hues, so a hue accelerates retrieval and never
identifies). That is structural: exactly one function draws a mark and it takes
the name it prints, the test asserts `view.ts` holds a single `#crew-`
reference beside `esc(name)`, and `.actor { white-space: nowrap }` keeps the two
on the same line.

## An owner verdict, under a go the human already gave

The shaper-cannot-judge rule exists for one failure: the human commits on the
strength of a description only its author ever read. Where he has already given
the go, that failure
is not available. He is not being informed by the judgment; he made the decision
the judgment exists to support, and the store was refusing to record a decision
that had already happened.

So `operator_direction` lifts the same-shaper refusal, and nothing else. It does
not lift the Proposed/Paused window, the stale-revision precondition, the
FAIL-governs rule, or the human-only go. Its price is provenance and honesty:

- Every field — `decided_by`, `source`, `quote` — is required once the key is
  present. An incomplete direction is worse than none, because it lifts the gate
  while leaving a reader nothing to check the lift against, so it is refused with
  nothing written.
- The verdict is stored as `operator_directed` and `ReadinessReview.independent`
  reads false. The row's `readiness_basis`, the go event's payload and The List's
  rank line all carry it, because `shaped` is read in all three places and by
  doctrine it means independently judged. The caveat travels with the word or
  the word lies.
- It is not a review substitute. The trust model is exactly `setShipNext`'s
  `decided_by`: an agent records a human decision with attribution, and
  attributing a decision he did not state is the same offense in both.

## The update precondition

Every rule `updateProject` enforces is a rule about STATE — a Canceled record
takes no writes but its hide flag, only an Active project ships, the
description's shaper cannot judge it shaped —
and each is decided against a `getProject` that finishes *before* the write
begins. A project has more than one writer (an interactive session's and a
bash-loop agent's, at least), so two of them interleave and the second one's
rules were checked against a project that no longer exists. The case that
matters: one seat declares `ready` while another rewrites the body, and the
readiness judgment ends up standing on text nobody reviewed.

So `roadmap_update_project` takes an optional `if_revision`, and
`roadmap_get_project` answers with the `revision` to pass back. A revision is
the seq of the last event recorded against the project — not a new fact, the
event log always held it, but a caller must not have to read a precondition off
the tail of a history array. It covers every write, not just updates: a claim, a
citation, a link or a rollup moves it too, which is deliberately conservative,
because a decision can depend on any of them.

Two things about it are load-bearing:

- **It is compared inside `db.transaction(...)`, and nowhere else.** Checked
  before the transaction it is checked at the moment it cannot hold. Once the
  comparison is under the write lock, a revision that matches means the read
  outside it is provably current — which is what makes every rule above it
  sound, not just this one field.
- **It is optional, and omitting it keeps last-write-wins.** Existing callers
  are unchanged; a write that turns on nothing you read needs no precondition.

This is the only conditional write the store has, and a caller outside it cannot
substitute for it. A proxy or client that reads, decides, and then writes has
exactly the same race, and repairing the loser afterwards with a second write is
one more unchecked write rather than atomicity.

### The read it depends on

A precondition is only as good as the read that hands out the token, and
`roadmap_get_project` makes seven queries. Read the project and its revision in
two snapshots and a writer landing between them returns the old body with the
new revision: the caller judges text it can no longer write over, the token
passes the comparison, and `ready` stands on the replacement — the same
corruption, rebuilt out of the read side. So `Store.projectSnapshot` takes every
fact the read returns inside one transaction, and the tool returns that.

Its transaction is DEFERRED, the one exception to the `.immediate()` rule above:
nothing in it upgrades a lock, so there is no SQLITE_BUSY to wait out, and a WAL
read transaction holds one consistent snapshot from its first statement to its
commit. Readers do not block the writer either — a second connection still
commits mid-read, it is simply outside the snapshot.

What the token covers is the project's OWN record. `blocked_by` and incoming
`deps` are facts about other projects — a blocker archived, a relation added
from elsewhere — and those move without appending an event here. The tool
description says so, and a test pins it down: a caller whose decision turns on
the dependency graph needs more than this revision. Widening it to the
dependency closure was the alternative and is worse — every edit to a neighbour
would refuse writes to a project nothing touched.

## The Helmo seam

Two additions in the helmo repo (H-172), a public API commitment — resist
widening: a `project` tag on tickets (the join key for rollups) and a
`project` filter on the ticket query. The third, the standing notice on queue
responses, was retired because the roadmap itself
carries the shipping order, so a hand-maintained copy of it on every queue
read only drifts. The roadmap holds no code
path into Helmo: an external rollup client reads metered
cost from Helmo tickets tagged with the project id and records the rollup
via `roadmap_record_actual`.

R-46 adds a second client on the same seam, and it is deliberately not in
this package. `remaining_work` and `shipped` — the open tagged tickets with
their holds, the standing templates, and the closed work that left a result
behind — are joined onto the list document in `packages/cli/bin/serve.js`,
the one process that already holds both views (the Overview check-in is the
precedent). The stores still do not read each other (R-47 C1), so the Roadmap
view served on its own answers `/api/v1/roadmap` WITHOUT those fields. That
absence is the reading: unknown, because nothing here could look. A surface
that renders it as "nothing outstanding" is wrong, and this package must
never supply an empty array to make the shape uniform — an empty array is a
claim to have looked. The join also excludes recurring templates from the
open count (a `schedule` ticket is the mechanism that watches an initiative,
never its scope) and names the hold on a held ticket, because a hold only the
operator can release leaves `needs_human` false.

The notice used to be the half of the seam an agent could not close (H-324):
a ship_next declared from a loop left a stale notice until a desk session
corrected it. Retiring it (H-1126) removes that drift entirely — ship_next is
read here, where it is written. Two caveats on the rollup itself:
desk sessions are unmetered, so a human-heavy project rolls up $0 (record
nothing rather than "cheap"), and list rows carry no cost, so the sum is one
`helmo-cli get` per tagged ticket — cheap in one shell pass, but the reason
a programmatic client stays on the v2 list.

## v2 parked in H-172

Gates/stances behavior, a programmatic roadmap→Helmo client, automatic
charter re-derivation, remote HTTP entry, estimation-learning analytics,
hygiene tooling, a CLI.

## Follow a correction through Work

With the unified `helmo mcp` server, record the revised direction with
`roadmap_record_direction` and read the initiative with `roadmap_get_project`.
Use the correction's `direction_recorded` event sequence with
`roadmap_link_direction_correction` and the affected Work ticket references.
The bound `ROADMAP_LEADER` or an operator can add links. Each ticket owner
uses `helmo_record_direction_correction_response` to say what changed and
provide an evidence reference. Open the initiative in `helmo serve` or use
`roadmap_get_direction_corrections` to see the linked owners, their responses,
and outstanding tickets.

Links are Roadmap events keyed to the original direction revision. Responses
are Work events keyed to the initiative and that revision. Their projection
uses the latest response for each explicitly linked ticket. Both stores keep
their existing schema, and ordinary ticket routing and completion are independent
of correction links.
