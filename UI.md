# Helmo UI component contract

shadcn/ui is the required component foundation for Helmo. This applies to the
application shell, Overview, Team, Work, Roadmap, Runtime, embedded surfaces,
standalone entry points, and UI prototypes. Read this contract when designing,
building or reviewing any of them.

## Standard upstream implementation

The governing requirement is a completely standard shadcn/ui implementation,
compatible with full upstream upgrades, with zero customization or deviation.
This supersedes the earlier permission for estate-specific styling and the
compatibility wrapper used by the first shell preview.

Use the official installation and registry workflow with
[`--preset b6YWkyPAm`](https://ui.shadcn.com/create?preset=b6YWkyPAm).
It resolves to Nova; Mauve base, theme and chart
colors; Inter; small radius; Lucide; default menu color; subtle menu accent;
and an inherited heading font. Retain the existing Radix primitive explicitly
with `--base radix`: this preset code does not encode the primitive base.
The resulting style is `radix-nova`, with TypeScript/TSX and CSS variables.
This replaces the earlier neutral/system-font configuration.

Zero customization means no deviations from this official generated preset.
Its selected font, colors and radius are the approved baseline. Install directly
from upstream, without an estate checkout as an intermediate source or upgrade
dependency. Keep generated component source and styling unmodified. Do not add
font/theme overrides, custom CSS resets, cascade-layer changes, selector
rewrites, style overrides or patched component behavior.

### The one addition: four status colors

The four-role status palette is an addition beside the preset. Use the
documented [Adding New Tokens](https://ui.shadcn.com/docs/theming) path and the `className`
composition the [Badge](https://ui.shadcn.com/docs/components/radix/badge#custom-colors)
and [Alert](https://ui.shadcn.com/docs/components/radix/alert#custom-colors)
pages show: application tokens in an application stylesheet, named from
application components. It permits nothing else. No generated file changes, the
Mauve base/theme/chart colors, Inter and the radius are untouched, and
`upstream:check` still proves every generated file byte-identical.

The palette lives in `packages/shell/src/status.css` (eight tokens: an ink and a
tint per role, in light and dark) and its meanings live in
`packages/shell/src/Status.tsx` — one `StatusBadge`, one `StatusAlert`, and the
mapping from each domain state to a role. No area carries a hex or its own
severity rule.

| Role | Means | Light ink / tint | Dark ink / tint |
| --- | --- | --- | --- |
| `info` | information, in progress | `#496A8A` / `#EDF2F7` | `#A9C3DB` / `#26333F` |
| `success` | success, healthy | `#496B55` / `#EDF4EF` | `#AECBB7` / `#29372E` |
| `attention` | needs the operator | `#886528` / `#FAF3E5` | `#D9BD87` / `#3D3424` |
| `failure` | failure, urgent intervention | `#8A4145` / `#F3D6D6` | `#E9B0B0` / `#563636` |

The failure tint is stronger than attention so urgent intervention is
distinguishable at table density. Badge text also names the state.

Three rules make it a signal rather than decoration, and all three are enforced:

- **Ordinary and deliberate states take no color.** Queued work, a capacity
  hold, a dependency wait, a date gate, a parked project, a stopped or idle
  loop, and a closed ticket under a "Done" heading all stay the chrome they
  were. Colouring them is how a backlog starts looking like an incident, and
  then nothing stands out. Amber means operator attention; red means it has failed. A loop
  in `BLOCKED` is amber, not neutral: the neutral cases are the deliberate ones,
  and a blocked loop has downed tools and will not restart on its own.
- **Red outranks amber.** `failure`'s tint stands off the ground it is on by at
  least 0.2 more than any other role's, in both themes. Asserted as an ordering
  with a floor under the margin rather than as four fixed ratios, because the
  point is the relationship: a later revision may move any of these colours, and
  what must not survive it is failure quietly flattening back to the rest.
- **Color is never the carrier.** The tint is deliberately 1.10–1.87:1 against
  its surface, so even the loudest of them cannot meet the 3:1 a meaningful
  non-text indicator would need — which is exactly why every role is applied to
  something that already says what it means in words. The ink is what is
  measured: ≥4.5:1 on its own tint and on every preset surface it can land on
  bare, including a row while it is hovered and while it is expanded.

`test/status-palette.test.mjs` holds the tokens, the meanings, the arithmetic
and the ordering; the fixed palette values are written out there the way the
preset selection is written out in `test/upstream.test.mjs`, so the file cannot
check itself against itself. `scripts/verify-ui.mjs` measures the computed colors of
every rendered role on every layout in both themes, finds them by the
`data-status-role` marker rather than by the selectors this change touched, and
fails if a role is never rendered at all — an unpainted palette would otherwise
pass every assertion above it. It checks the red-outranks-amber ordering too, on
the rendered fills and on each ground a chip was actually found standing on, and
refuses to pass unless failure and `attention` were really compared on one
ground in both themes.

Two things about how it reads a color, because both were wrong once and each
hid the other. **The renderer resolves every value, not a regex.** Preset
surfaces are declared in `oklch` and `getComputedStyle` returns them that way,
so a reader of the numeric components gets a colour that does not exist; each
value is painted to a 1×1 canvas and read back in sRGB instead. **Translucent
layers are composited.** Upstream's `TableRow` tints a hovered and an expanded
row with `bg-muted/50`, so a ratio against the declared colour is one nobody is
looking at. Both row states are measured, and each must be shown to have
actually moved the surface before a role on it is read. There is no selected
state to measure — the product never sets `data-[state=selected]`. A closing
assertion keeps that sound as the product grows: every role in a row paints its
own opaque tint, which is the real reason a row's hover cannot change a ratio,
and `inkRole` in a row is what would break it.

### Charts: the preset's ramp is sequential, and theme-invariant

The `chart` component is in the pinned inventory and arrives with
`recharts` — the registry item's own pinned dependency, installed as a shell
dependency like `radix-ui` or `@tanstack/react-table`, not vendored. A refresh
that adds it churns the `"use client"` directive on unrelated generated files;
that is upstream's output for the new inventory, not local drift.

Two facts about the preset's chart colours, before composing anything with them.
`--chart-1` through `--chart-5` resolve to **one sequential ramp**
(L 0.865 → 0.263 at a single hue), and `:root` and `.dark` declare the **same
five values**. So they cannot carry categories: whichever step tells two series
apart on a light card disappears on it or on a dark one. Measured against the
card each lands on, light / dark: `--chart-1` 1.51 / 11.72, `--chart-2`
5.10 / 3.48, `--chart-3` 8.05 / 2.20, `--chart-4` 10.83 / 1.64, `--chart-5`
15.52 / 1.14. Only the middle of the ramp survives both. They are the right
tokens for one measure, or for an ordered ramp, and the wrong thing to reach for
when a reader has to tell series apart.

What that means in practice: a multi-series reading is drawn as small multiples
— one chart per series, each with its own scale and its own label — and colour
carries nothing. Team activity does that, in the one ramp step that reads on
both themes (`--chart-2`), and `verify-ui.mjs` holds the rendered bars to a
floor of 2:1 against the card they are drawn on, in both — which is what
rejects either end of the ramp. Colour is never the carrier here either: a
series is identified by its row and its label, and every figure is in words in
the numbers table.

Compose the application through documented shadcn components, props, variants
and block patterns in the standard React/Tailwind setup. The framework owns the
page styling. Replace the old DOM-adoption and runtime CSS-rewriting bridge;
preserving that bridge is not a migration requirement. Helmo's routes, data,
content and application behavior remain application code, separate from the
upstream components. Preserve their behavior while replacing their rendering.
If an existing requirement cannot be met by documented composition, identify
the exact conflict for a decision instead of inventing a local exception.

A matching appearance, a component import or equality with another project's
copies does not establish compliance. The comparison baseline is the recorded
official CLI output for the selected configuration, including its supported
alias/import and workspace transformations, not raw pre-transformation registry
bytes. Record the CLI version, retrieval date, resolved preset, lockfile and
generated-source hashes: pinning the CLI alone does not freeze remote registry
content.

### Official setup and workspace integration

The clean reference was generated with shadcn 4.21.3 using
`init --template vite --base radix --preset b6YWkyPAm --no-monorepo` in a
disposable directory. This is the reference recipe, not a command to overwrite
the Helmo repository. Use the official Vite/React/Tailwind v4 installation in
the frontend workspace. Keep its complete generated CSS imports, preset tokens,
base layer and font application, including the Inter package import and
`html` font baseline. Keep the standard `shadcn/tailwind.css` dependency; do not
eject it or hand-inline it. Use the generated Vite theme provider and its root
theme classes. Do not create a separate theme mechanism for embedded or
portalled content.

Configure `components.json` with the actual CSS path and supported aliases;
leave `tailwind.config` blank for Tailwind v4. A single frontend workspace can
own the UI components; unrelated backend packages need no shadcn scaffold. If
UI code is shared across frontend workspaces, follow the official monorepo
aliases/exports and component routing, keep style/icon/baseColor consistent,
and run the CLI from the consuming app. Do not rename/rebuild the whole
repository to imitate a starter's directory names.

For an existing initialized frontend, `shadcn apply b6YWkyPAm` is the official
preset migration command; inspect its effects in a disposable copy first.
Changing only `components.json`, or applying only theme/font, does not establish
full preset adoption. `shadcn preset resolve --json` must report `b6YWkyPAm`
with no fallbacks. For a fresh replacement frontend, initialize with the exact
preset and base above, then compose existing application behavior using it.

### Full upstream refresh and upgrades

shadcn distributes source code; upgrading the CLI or dependencies alone does
not update every installed component. Record the upstream version, preset,
component inventory and official refresh/upgrade commands. Prove in a disposable
copy that the entire installed component set can be refreshed without restoring
local patches, then build and exercise the application. Use the explicit
installed component inventory with `shadcn add <names...> --dry-run` / `--diff`,
then `--overwrite --yes` after reviewing the disposable result. `--all` means
all available registry components, not just those installed. Track registry
helpers/dependencies too; keep domain composition outside generated UI files
so an overwrite does not erase application behavior. Reconcile preset CSS and
documented migrations as well as components and package dependencies. When an
actual newer upstream version is available, test that upgrade and its documented migrations;
reinstalling the same version is refresh evidence, not a version-upgrade claim.
Future upstream breaking changes can require documented application migrations.
Compatibility means following that supported path without maintaining a fork.

## Use the components

The principal mappings are:

| UI responsibility | Foundation |
| --- | --- |
| Navigation and hiding the sidebar | `SidebarProvider`, `Sidebar`, `SidebarTrigger`, and the documented collapsible behavior |
| Simple and interactive tables | `Table`; the shadcn/ui Data Table composition where sorting/filtering or other table behavior is required |
| Charts | shadcn/ui Chart components and their documented chart-library composition |
| Actions and requests | Appropriate shadcn/ui buttons, fields, choice controls and forms |
| Disclosures and detail surfaces | Appropriate shadcn/ui Collapsible, Accordion, Dialog, Sheet, Popover or other documented component |
| Status, help and feedback | Appropriate shadcn/ui Badge, Alert, Tooltip, toast and related components |

These are component mappings, not decisions to add every listed component or
table feature to the product. The sidebar must be hideable using its existing
shadcn/ui capability; the trigger remains accessible. A space critique is not
authorization to replace the navigation framework.

## Header and separate windows

The sidebar show/hide trigger shares one compact header row with the current
view title and breadcrumb, when present, following the
[shadcn sidebar blocks](https://ui.shadcn.com/blocks/sidebar). Do not give the
menu toggle a separate row. Use the standard icon-collapse behavior: a fresh
desktop window starts collapsed with its icon rail visible, and each window
keeps its own explicit choice across refreshes. The trigger stays in the
existing view header; mobile retains the generated offcanvas behavior.
Use the selected generation's upstream header composition, including the
separator alignment. The inspected `radix-nova/sidebar-07` page uses
`data-vertical:h-4 data-vertical:self-auto` on its vertical separator; the
rejected preview omitted the alignment part. Follow the whole documented
composition rather than patching the generated Separator source.

Every page has an upper-right icon control in that same header row to open
the current page in a separate window. Use the shared shadcn icon Button and
Tooltip with an accessible name such as "Open in new window". Preserve the
current view context, including applicable filters and scope, and keep the
original window in place. Navigation and sidebar changes in one window must
not unexpectedly change another monitoring window.

A light/dark icon control sits immediately beside that popout control and uses
the generated theme provider, including its stored choice. Work's group-count
badges follow its title in the header; an Archived badge and the completed-list
footer both lead to the existing whole-record reading. Content does not repeat
the page title already present in the header.

Request the new window directly from the user's click. Browser preferences
and popup policies control the final window/tab behavior; verify the actual
supported desktop browsers and provide a usable fallback if opening is
blocked. Opening the page must not perform work actions or submit forms.
The application supplies no size or placement after the initial open request:
browser policy chooses the initial window, and later polling, navigation and
reload must not resize, reposition or recreate it.

## Preserve the product while aligning it

Keep the agreed information architecture, product meanings and working
interactions. Resolve each widget's exact information and behavior
incrementally; do not turn broad subject areas into an assumed widget count or
window arrangement. Small, simultaneously visible monitoring windows require
efficient space use and readable content within the component system.

Preserve decision versus human-action versus sitting semantics, offered
choices, stale-answer protection, result links, copyable references, history,
refresh behavior, keyboard access and visible missing/stale data. Keep
installation isolation, API and route compatibility, and standalone entry
points intact. Component migration grants no new authority to mutate records,
dispatch work, release software or activate an installation.

Historical descriptions of zero-dependency HTML views and token-only adoption
describe the legacy implementation. They do not authorize new bespoke UI or
override this component requirement. Earlier estate-theme preservation does
not override the standard upstream styling requirement.

## Review and completion

A UI change names the upstream components/patterns it uses and the exact
product behavior it changes. Review the component source/imports and rendered
behavior, not appearance alone. Use actual components in prototypes too; if
the preview tool cannot render them, use component references to discuss the
decision rather than presenting a custom imitation as the implementation.

An alignment audit compares generated components, styling and composition
against the official baseline and inventories every rendered surface.
Alignment is complete only with zero local customization or deviation and
passing behavior, accessibility, theme and viewport checks. An outer shell
around bespoke inner views does not close the audit. Verify typography and
alignment visually, including portalled drawers/tooltips. Window acceptance
uses actual simultaneous windows and the blocked-popup path; a stubbed
`window.open` or navigating one page is not that evidence. Independent
reviewers check the exact candidate and full component refresh proof.

## Where this stands

The foundation is now a standard upstream implementation. `packages/shell` is
the official `shadcn@4.21.3` Vite project for `--base radix --preset
b6YWkyPAm` — Nova, Mauve, Inter, small radius, TSX, lucide — with `sidebar
breadcrumb card badge alert collapsible` and their dependencies installed from
the registry. Every generated file is byte-identical to what that CLI writes:
proven by regenerating the pin into a throwaway directory and comparing, not
by comparing with another project's copies. The custom DOM-adoption and
CSS-rewriting bridge is gone, preflight and the cascade layers are upstream's,
and the font baseline is the preset's own Inter, which is also what removes
the missing-font defect. The header divider follows the sidebar block's own
composition (`data-vertical:h-4 data-vertical:self-auto`), which is what
removes the misalignment.

`packages/shell/upstream.json` records the version, template, base, preset,
inventory, official commands, what the preset resolves to, and a sha256 per
generated file. The preset is an opaque code, so the generated files alone
cannot say which one produced them: `upstream:check` asks the CLI
(`preset resolve --json`) inside the project it just generated and fails if
that is not `b6YWkyPAm` with no fallbacks, and the offline test carries
the expected preset as a separate constant, so a pin edited to a different
preset and refreshed is internally consistent and still fails.
`npm run upstream:check --workspace @helmo/shell` is the conformity proof and
`upstream:refresh` is the refresh path; `-- --cli <version>` aims either at a
newer release. 4.21.3 is the current latest, so the recorded evidence is a
same-version full refresh, not a version-upgrade claim.

**Roadmap is a compact reading.** Its groups are standard Data Tables — the
documented shadcn composition, which is TanStack Table v9's feature set
(`tableFeatures`, `useTable`, `table.FlexRender`) over the generated Table —
in the shared `packages/shell/src/RecordTable.tsx`. A row carries the rank,
the reference, the title, the server's own ranking explanation, the state, the
health where its owner has recorded one, and the recorded usage estimate, in
the ranked order the server sends. Expanding a row shows the opening of the record, bounded at 320
characters and cut at a word boundary, plus the way into the full record:
it is an excerpt and is never presented as a summary, because no stored field
says in one line what a project is and deriving a sentence would put a meaning
in front of the reader that nobody wrote. The complete project — body, parked
reason and its exit, citations, claims, dependencies, history — is an
unmodified Sheet, opened from the title without expanding first. The old
"Waits on" and "Advances nothing stated" badges are gone: the server's
explanation already says both, under exactly the conditions the badges tested,
and only ever on a row that also carried the explanation.

**Roadmap's groups are the seven statuses, and the view owns that list.** Not
the server's grouping, which never had one, and not five sections named after
shipping stages: Active, Planned, Proposed, Paused, Monitoring, Completed,
Canceled, in that order, each heading stating its own count. Three
things follow, and each of them was a defect before:

- **Planned, Active and Proposed draw whether or not they hold anything.**
  Planned above all: a go-ahead with nothing underway had no section at all, so
  an initiative the operator had authorized and nobody had started sat under the same
  heading, with the same badge, as work in flight. `PLANNED · 0` is the
  reading, and the heading is the only place it can be made.
- **A hidden record is absent, and still reachable.** `archived` is a flag over
  a status, never a status: it says whether to draw the row, never what became
  of it. So hidden rows are in no section — an "Archived" group is finished
  records reading as a sixth state — and a footnote names each with the
  status it kept, linked to its own record.
- **Health is drawn and never derived.** Its owner sets it with a reason, which
  travels with the word on the row as well as in the record. `projectHealthRole`
  in `Status.tsx` is the one place that maps the three readings, and the only
  roadmap mapping that colours a Paused or Proposed row at all: a delivery its
  owner stopped on purpose is the system working, and a delivery its owner says
  is Off track is not.

**The record answers what remains and what shipped before it shows the body.**
Both come from the work store, joined in `serve.js` because the two stores may
not read each other, and both print the server's reading and coverage sentence
verbatim — "N open of M tagged", recurring templates listed apart as what
watches the initiative, no percentage anywhere. An absent field reads as
*unknown*, never as "nothing is outstanding": a Roadmap served standalone has
no such field at all. They sit above the body because a record can carry five
thousand characters of filing history and a reading under it is one nobody
scrolls to.

**Work is the same compact reading.** In motion, Ready, Blocked, Scheduled and
Standing retain separate always-visible `RecordTable` sections. Scheduled future
work and Standing recurring definitions are distinct from current pickup work.
Dependency-only waits appear in Ready without changing worker eligibility.
Genuine obstacles remain Blocked. Within each category, connected groups show prerequisites before dependents,
normal queue order for ties, and at most one indentation level with ├── and └──
connectors. Cross-category dependencies name and link the existing row in its
category; no ticket is counted twice. Shared prerequisites link to their
row, cycles are explicit, and lane filtering names missing context without dropping
matching tickets. Done and Cancelled keep their own tables.
The columns are chosen for scanning: the title and, beside it where the column affords both, the
reference; the stream/project/type beneath them; the state, the priority, the
owner, and when it last moved. Those columns do not fit a phone, and the record
column's floor is what decides where the horizontal fold falls: a row's work and
its state stay inside a 390 window, and the priority, owner and last movement
are what the region's label offers to scroll for. A row also carries the signals that should reach the operator before he opens anything — what it waits
on, that it is on hold, a date it cannot start before, a stale release
handoff, a confidence below routine, an acceptance state, a closed ticket with
no evidence — in their short form only. The sentence behind a hold or a stale
handoff is in the record, exactly as Roadmap's parked reason is: a sentence in
a row is what made the cards tall. Expanding gives two readings and names each
for what it is — where the record stands, from its latest recorded progress
note, and how the record opens, verbatim and bounded the same way — plus the
way in. Neither is ever called a summary, because no stored field is one.
Composed text would look authored. Show both since a shared opening
does not tell the reader how a record changed, and a shared progress note
does not tell them how it started. The full
ticket is an unmodified Sheet reading in the order a reader wants it — what
the work is, what stands in front of it, the last recorded progress, what it
produced, its dependencies and history, and the recorded token and usage
figures last, where an estimate belongs rather than at the top of the record.

**A view's groups line up, and the geometry is the view's own.** Each group is
its own table, and under automatic layout each sized its columns from its own
content, so the State column could begin at different offsets in different groups.
`RecordTable` lays its columns out fixed, so every column is the width it asks
for and the groups of one view agree by construction. Three consequences are
load-bearing.

The record column's floor cannot be a minimum on the cell — fixed layout does
not consult one — so it is the table's own `minWidth`, which each view states as
its fixed columns plus that floor; a column widened without it moves the fold.
Roadmap's floor is smaller than Work's, because the rank column in front of it
spends width Work's does not.

Which columns that floor has to keep inside a 390 window is each view's own
call, declared beside the widths as `RecordTable`'s `aboveFold` and carried to
the browser as `data-above-fold`: Work's work and state, Roadmap's project and
state, Team's member and context, Runtime's loop and that loop's state.
Runtime's loop table is not a `RecordTable` — it has no expanding record and
drives no TanStack table — but it declares the same geometry in its own file:
`table-fixed`, a width per column, a floor of 944, and State as the `w-full`
column, because State is the one holding prose. `verify:ui` measures exactly
what a table declares, fails naming any column the fold cuts, and fails a table
that declares nothing at all. Checking only for a column named `state` would miss views where the badge is in another column.

Fixed layout reserves declared column widths and leaves the rest to the
title. Long assignee, workstream and model labels wrap. The browser check
measures descendant edges and unwrapped text against each cell's content
box. Fixtures include long values so wrapping is actually exercised.

Two things on Runtime the fixture still does not hold, stated so nobody reads
its green as covering them. **`table-fixed` itself**: with the floor and the
widths in place, taking fixed layout away leaves the fixture's content inside
944 and nothing goes red — the page-overflow assertion only fires once content
reaches the slot, which is the content-dependence this all removes. An excessively long fixture name would distort Team to test Runtime. Check
Runtime geometry directly instead. **State's 256**: the reason paragraph wraps,
so narrowing that column does not spill anything — it just turns prose into a
tall ribbon. The fold bounds the column from above; nothing bounds it from
below, and the number is a judgement the comment at the call site has to carry.

Team's member column still needs to accommodate long names without relying
on the current fixture widths.

Decision needed, Action for you and Needs a sitting keep their own cards above
the tables, with their own controls, their complete question or action and the
answer path unchanged. A `#H-n` fragment naming one of them scrolls to that
card and opens no Sheet over it: a modal between the operator and a request he came
to answer would be the one failure this surface cannot afford. The result
heading counts the results a ticket recorded and no longer calls that count
"recorded" — on the legacy records every purpose in it is the frozen
`kind === "url"` guess, and each line underneath already says so.

**Overview includes Roadmap now.** The approved fifth Card follows the four
established readings, preserving their order and desktop position. It shows
visible Active, Planned and Proposed counts, followed by each recorded At risk
or Off track initiative with its reason and a link to its full record. Hidden
initiatives contribute neither counts nor concerns. Missing health is stated
explicitly; no concerns recorded is never presented as all projects healthy.
The composition uses generated Card and Button components and the existing
StatusBadge health mapping. No generated component or theme file changes.

**Overview opens with what got done.** The first widget is one wide Card of up to six completed records from a rolling 24-hour
window, composed from the generated Card, Badge, Button and Separator in
`packages/shell/src/RecentResults.tsx`. Category, review state and delivery are
words first and styling second, so removing the colour loses nothing — the
four status roles are applied through `StatusBadge` exactly as elsewhere. A
result ref reuses the Work record's own `Reference`, so reachability and copy
behaviour are one implementation rather than two surfaces that eventually
disagree about whether a ref opens. Nothing is inferred: a record whose author
never said what it produced reads *Completion account missing*, an old
ticket's routing noun shown as a category is labelled *from its type*, and an
empty window says so rather than drawing nothing. The window itself comes from
the server with the rows, so a card held over from a failed refresh labels the
window it describes instead of being redrawn against the browser's clock.

**Overview says what happens next.** The second widget is one
wide Card in `packages/shell/src/Runway.tsx`: a headline range, three named
outcomes with the seat accountable for each, and the first step the operator keeps.
Its whole discipline is in the headline, which distinguishes three readings a
single number would collapse — *About N hours* when everything admitted was
measurable, *At least N hours* when part was not and this is the floor, and
*Hours unavailable* with the concrete missing basis when nothing could be
measured. A floor presented as a total is the one way this card could mislead
him into not checking in, so it is labelled in those words with the count of
unmeasured items beside it. An outcome nobody can time is still named and reads
*timing unknown* rather than borrowing the row above's hours. Sub-hour ranges
are read in minutes, because a reader wants to know whether to come back after
a coffee or after lunch, not to see the arithmetic. Everything justifying the
number — the exclusions and why, the unmeasured items, the sample basis, which
seats were counted, and what the forecast does not model — is behind one
disclosure. Colour follows the same restraint as everywhere: queued work, a
deliberate hold and a date gate stay neutral, and the two readings that are
about the operator carry a role.

**An incident interrupts, and says it is not asking.** The notice band sits
above the four Overview widgets in `packages/shell/src/
IncidentNotices.tsx`: at most three lines, each one incident and the moment it
was recorded, and nothing at all when no incident is unresolved and none was
recorded in the rolling day — so an incident is the only thing that may push the widgets down.
Its loudness is the loudest thing it carries, through `incidentNoticeRole`:
red is an incident recorded as still happening, amber is unresolved, green is
a verified resolution, and an earlier notice on a closed incident takes no
colour rather than keeping its red under its own green. The board behind it,
on Incidents, is the record of what he was told — the moment, the changed
fields in words rather than the codes the server sends, and a count of what
the day window is not showing. Neither rendering is a request: both say in
words that nothing on them is waiting on him, because the surface that does
wait, `needs_human`, withholds the ticket from every agent queue and a live
incident is exactly the work that must not be parked.

**All five areas now use the same standard application.** Overview, Work,
Roadmap, Team and Runtime share the official sidebar and components. Work,
Roadmap and Runtime standalone entry points serve that same built document;
`?section=awaiting` draws only the awaiting family and reports its count and
height to a same-origin embedding parent. All three legacy HTML/CSS renderers
are removed. Product behavior lives in `App.tsx`, `WorkRecord.tsx`,
`RoadmapView.tsx`, `TeamView.tsx` and `RuntimeView.tsx`; generated components,
hooks, theme provider and styles remain untouched official output.

The browser verification runs after `npm run prepare:cold && npm run build`
in a disposable checkout of the exact commit: `npm run verify:ui --workspace @helmo/shell`.
Never run it against the shared checkout's intentionally unchanged compiled
artifacts or rebuild that checkout as a workaround.

`verify:roadmap` is the other half of that question and is not part of the
gate: `npm run verify:roadmap --workspace @helmo/shell -- <origin>` reads a
RUNNING installation and checks that what the Roadmap page states and what its
own API serves are the same thing — the sections against the served statuses,
the hidden rows against the flag, health against the rows that carry one. It
exists because `verify:ui` proves every reading on a store it builds itself,
and a page that is right about a fixture can still be wrong about a store
written over months of real use. Expectations come from the installation's
API rather than being written down, so it is run against an installation after
adoption, not instead of the gate. One thing it learned the hard way: a status
word is checked where a status is STATED — the section labels, the `state`
column, the record's own badge — because "shipping" and "parked" are also
ordinary English, and a whole-page search for them went red on a line of the
operator's own charter that used one as a verb.
It uses synthetic stores and the managed headless browser, exercising actual
answers, copies, disclosures, two simultaneous windows, stale-answer refusal,
embedded sizing, failed refreshes, keyboard table scrolling and both themes at
390, 640 and 1280 pixels. At 390 it also measures where each record table's
fold falls, by `data-column` rather than by the words in a cell; the page
itself never overflows there — the table scrolls inside its own container — so
no other measurement in the run can see a state cut in half. At every width it
compares the column geometry of a view's groups against each other, by offset
and width from each table's own left edge, and fails naming the shapes that
disagree; it also fails on anything inside a cell reaching past the column
holding it.

It asserts at every width that the page itself does not scroll sideways, and
uses declared geometry to catch content-dependent overflow. A table's automatic minimum can escape its scroll container. `overflow: hidden` does not remove that minimum. Inline-size containment can hide the symptom, so Runtime declares its geometry directly.

**A control an outside check drives carries a name.** `data-column` is one,
`data-above-fold` the declaration it is measured against; the Ratify button's
`data-helmo-control="ratify"` is the other. External acceptance checks can drive the running app, so it can only address a control through the DOM — and addressing it by
its visible words means a reworded label silently turns that stop into "no
question to answer" rather than red. Rename or restyle freely; keep
the hook. Every one of those 30 layouts is audited against
WCAG 2 A/AA by axe-core, a devDependency of `@helmo/shell` resolved from the
package — there is nothing to set and no way to skip it, and the run asserts
the audit count so a layout that went unaudited is a failure rather than a
quiet omission. A clean `verify:ui` is therefore accessibility evidence. API tests retain
readiness, blocked-sitting, nonce/fingerprint and installation-isolation
coverage. Removed source-string tests described the superseded HTML/CSS, not
the browser's behavior; they do not define the new component structure.

**Team reads what a seat is configured to carry, and what it spent.** Its one
`RecordTable` gives the configured-context composition the column after the
member, because context is what this view is for; memory, period tokens and
notional dollars are what the region's label offers to scroll for. The
composition bar is the preset's own chart colours — a category is not a
severity, and the four status roles keep their meanings.

Give the context column a readable total and a 12px bar. The badge is deliberately untouched —
its colour and weight belong to the shared status system, and a view that
restyled one surface's badge is how one state ends up two weights on two
pages. And the preset's chart tokens resolve to a near-monochrome value ramp in
both themes, so three hues read as two tones. The colours stay the preset's, so
position carries the composition instead and is made visible: a gap draws every
segment boundary in the track's own colour, which holds whatever the hues do,
and the legend states that it reads left to right along the bar. Colour was
never the carrier here — the bar's `aria-label` and the legend both say the
real numbers in words — but a bar that promises a composition has to show one.

A row states what the roster configured and never what ran, because it sits
beside a live state badge. A seat that rotates has no single configured model,
so the row refuses to pick one of them: it says how many there are and how one
is chosen, the Sheet names them all, and `by_model` — the one reading on the
page taken from what sessions really did — carries its own heading saying so.
Reporting only the primary could imply that a running session was using that
model. A member opens in an
unmodified Sheet: every configured file with its size, its own `cap_tokens` and
a bounded reading of it, the memory corpus beside the startup total rather than
inside it, the overhead nobody can measure named rather than left at zero, and
the period's usage by model and by day. Three distinctions are load-bearing and
each is asserted in `verify:ui` on a fixture configured to exercise it — what
Rev composes against what the CLI discovers, what loads at startup against what
is available to read, and what is measured against what is not. Only two states
take colour: a file over its ratified cap is amber because only the operator ratifies
a new one, and one the shim cannot read is red because that seat's next launch
already fails. `tight` and `uncapped` stay neutral — a file deliberately kept
near its cap is the system working. No whole-session cap is shown, because none
is configured and a model's context window is not one.

**Below the table, every configured agent the roster gives no loop.** Its own
section rather than rows in the table, because none of the table's columns
exists for one: no live state, no spend window, no measured inventory, no
receipt. What it shows is the contract, drawn by the same `ContractBody` a
seat's uses — one rendering, for the same reason there is one derivation: the
same bytes must not read two ways on two blocks. The route readings are the
caller's, so a refusal here never prints a roster line nobody can write, and
the footer says no run of it is measured rather than leaving a reader to read
silence as a clean receipt. The count beside the period buttons now states
both numbers, because one of them used to stand for both. A refused agent gets
its own page alert, not the seat alert: no loop is stopped by it, and "seats
are refused" would send a reader looking for a stopped loop that does not
exist. An absent `agents` field is drawn as an amber unknown — "unknown, not
none" — since a page claiming every configured agent has a loop, on no basis,
is the same complete-looking surface the incident was.

**The four status colors are in.** Work's state and signal badges, Roadmap's
state badges, the three awaiting-request chips, Runtime's supervisor, loop
states and usage severities, and every alert now read in the approved roles;
everything deliberate or ordinary stayed neutral. `src/status.css` and
`src/Status.tsx` are the only places a status color or its meaning is written.
The stock `destructive` variant is no longer used for an application failure:
use the application failure color, which is tuned for both themes. A refresh that failed while the last good reading is still on screen is
amber, not red — nothing is broken for the reader, the reading is just old.

Two things in the build are upstream's behavior rather than product decisions,
kept because keeping the generated files unmodified is the requirement: the
template's theme provider stores a light/dark choice in `localStorage` and
toggles it on the `d` key. Window placement, a multi-monitor arrangement, and
initial sidebar visibility in a popped-out window remain undecided; the
application opens with the sidebar shown and reads no cookie back, so no
window moves another.

## Upstream references

- [Components and code distribution](https://ui.shadcn.com/docs)
- [Installation for Vite](https://ui.shadcn.com/docs/installation/vite)
- [CLI](https://ui.shadcn.com/docs/cli)
- [components.json](https://ui.shadcn.com/docs/components-json)
- [Monorepo integration](https://ui.shadcn.com/docs/monorepo)
- [Theming](https://ui.shadcn.com/docs/theming)
- [Vite dark mode](https://ui.shadcn.com/docs/dark-mode/vite)
- [Sidebar (Radix)](https://ui.shadcn.com/docs/components/radix/sidebar)
- [Table](https://ui.shadcn.com/docs/components/table)
- [Data Table](https://ui.shadcn.com/docs/components/data-table)
- [Chart](https://ui.shadcn.com/docs/components/chart)

Use the documentation for the selected component generation and primitive
variant. An upstream example is not permission to silently change the
project's established configuration.
