// The required-context contract: what a seat's constitution says it starts
// with, versioned, and what each entry route does about it (H-3896, R-57).
//
// `systemPrompt` composes exactly the constitution plus each roster skill,
// whole. So a profile sentence like "When you start, load crew
// `doctrine/leadership.md`" delivers nothing unless the roster NAMES that
// file: the requirement is prose in one place and the delivery is
// configuration in another, and for every launch before 2026-10-31 the two
// disagreed with nothing going red. `context-coverage` could not catch it
// either — it proves what WAS composed arrived and has no notion of what was
// REQUIRED.
//
// This file is the one record that answers "required": the launcher's refusal
// and the Team surface's reading are both projections of `contract()` below,
// so an operator cannot be shown a list the enforcement does not use. Before
// R-57 the launcher derived its own set and the view showed none at all, which
// is how a requirement stays invisible until a session is already running
// without it.
//
// Three readings the contract keeps apart, because collapsing any of them is
// a way to mislead:
//   - POLICY vs DELIVERY. `contract()` says what is required and where its
//     body is; it never claims a run received anything. Receipts belong to
//     `contract-receipt.ts`, where a launch's recorded `version` says which
//     reading of this policy its evidence is about.
//   - REQUIRED vs CONDITIONAL vs ADVISORY. Only the first is a launch
//     obligation. The other two are shown because a conditional read aimed at
//     a file nothing answers to is exactly the silent-nothing H-3915 found,
//     and an unclassifiable sentence is how the next wording change goes quiet.
//   - ENFORCED vs UNSUPPORTED routes. Helmo enforces the roster and ad-hoc
//     routes. It does not serve summon, and `routes` says so in words rather
//     than leaving a reader to assume coverage from silence.
//
// What an undelivered body MEANS depends on who described the launch, and
// getting that wrong once already broke a route (H-3912): a roster entry is a
// declaration that must be right, while a session described ad hoc from a
// constitution has no declaration and no flag to add one, so the roster's
// remedy sentence is uncreatable there. `DeliveryRoute` below is that
// distinction; a new caller must say which it is.
//
// crew:tools/context-check/delivery.mjs asks the same question of the
// configuration at rest, so estate CI goes red before a seat's next launch
// does. The two derivations are deliberately the same semantics in two
// runtimes — this one cannot import a crew tool, and a launcher that trusted
// an external checker would be back to delivery-by-prose. Change one, change
// both; the selftests on each side carry the same cases.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Anchors that classify a pointer to an estate instruction file.
 *  `required` means the body must be in the composed prompt at launch;
 *  `on_demand` means the profile itself makes the read conditional, which is
 *  a legitimate load rule and not a delivery obligation. */
const ANCHORS: { kind: PointerKind; test: RegExp }[] = [
  { kind: 'required', test: /when you start/i },
  { kind: 'on_demand', test: /at an assignment/i },
];

/** Paths in a profile this file has an opinion about. Narrow on purpose: a
 *  profile names many files for many reasons, and only the estate's shared
 *  instruction corpus is delivered by composition. */
const POINTER = /`(doctrine\/[A-Za-z0-9._-]+\.md)`/g;

export type PointerKind = 'required' | 'on_demand' | 'unclassified';

export interface InstructionPointer {
  /** As the profile writes it, relative to the repo the profile lives in. */
  path: string;
  kind: PointerKind;
  /** true when the sentence also claims the chapters the file's index lists. */
  chapters: boolean;
  sentence: string;
}

/** Where one sentence of profile prose ends and the next begins: `.`, `!` or
 *  `?` followed by any whitespace — a newline as much as a space — a blank
 *  line, or the start of a markdown list item whatever the line before it
 *  ended with.
 *
 *  Splitting on `'. '` alone could not see a line boundary, and profiles are
 *  written in lines. Two consecutive bullets read as one sentence, so
 *
 *      - When you start, load crew `doctrine/a.md`.
 *      - At an assignment, read crew `doctrine/b.md`.
 *
 *  put `b.md` under the first bullet's anchor and made a conditional read a
 *  launch obligation — a refusal (rc 78) with a roster line to add for a body
 *  nothing was required to carry. No profile in the estate corpus is worded
 *  that way today, which is why nothing caught it. */
const BREAK = String.raw`[.!?]["'’)]?\s|\n[ \t]*(?:[-*+]|\d+[.)])[ \t]|\n[ \t]*\n`;
const BREAKS = new RegExp(BREAK, 'g');
const NEXT_BREAK = new RegExp(BREAK);

/** The sentence a pointer sits in, normalised. Sentences carry the anchor, so
 *  a profile with two directives in one paragraph — or in two bullets —
 *  classifies each on its own words rather than on the paragraph's. */
function sentenceAround(text: string, index: number): string {
  let start = 0;
  for (const m of text.slice(0, index).matchAll(BREAKS)) start = m.index + m[0].length;
  const end = NEXT_BREAK.exec(text.slice(index));
  return text.slice(start, end ? index + end.index + 1 : text.length).replace(/\s+/g, ' ').trim();
}

export function pointers(profileText: string): InstructionPointer[] {
  const found: InstructionPointer[] = [];
  for (const m of profileText.matchAll(POINTER)) {
    const sentence = sentenceAround(profileText, m.index);
    const anchor = ANCHORS.find((a) => a.test.test(sentence));
    found.push({ path: m[1], kind: anchor?.kind ?? 'unclassified', chapters: /chapters it lists/i.test(sentence), sentence });
  }
  return found;
}

/** The files a doctrine file's own Chapters index names — the transitive half
 *  of "and the chapters it lists", so a chapter added to an index becomes
 *  required without anyone editing a profile. */
export function chaptersOf(doctrineText: string): string[] {
  // Split rather than one regex: an `m`-flagged `$` alternative matches the
  // blank line straight after the heading and reads the index as empty, which
  // is the quiet pass this whole file exists to prevent.
  const after = doctrineText.split(/^## Chapters[ \t]*\n/m)[1];
  const section = after ? after.split(/\n## /)[0] : '';
  return [...section.matchAll(/\]\(([A-Za-z0-9._-]+\.md)\)/g)].map((m) => `doctrine/${m[1]}`);
}

/** Reading the files, injectable so the tests can state a tree instead of
 *  building one. `readNamed` resolves a profile-relative path the way the
 *  profile means it — against the repo the constitution lives in — and
 *  returns null when nothing answers to it. */
export interface InstructionIO {
  /** One absolute path, or null when nothing readable is there. */
  readText(path: string): string | null;
  readNamed(rel: string): { path: string; text: string } | null;
}

/** A profile names `doctrine/x.md` relative to its own repo, and the launcher
 *  is handed only the profile's absolute path. The nearest ancestor that
 *  actually holds the named file is that repo: walking up finds it without the
 *  launcher hard-coding an estate layout, and finding nothing is a refusal
 *  rather than a guess. */
export function namedReader(constitution: string, readText: InstructionIO['readText']): InstructionIO['readNamed'] {
  return (rel: string) => {
    let dir = dirname(resolve(constitution));
    for (;;) {
      const candidate = join(dir, rel);
      const text = readText(candidate);
      if (text !== null) return { path: candidate, text };
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  };
}

export function instructionIO(constitution: string): InstructionIO {
  const readText: InstructionIO['readText'] = (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  };
  return { readText, readNamed: namedReader(constitution, readText) };
}

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

/** The derivation's own version, part of every contract version.
 *
 *  A change to how a requirement is READ moves every agent's contract version
 *  even where no file changed, and that is the point: a receipt recorded
 *  against the old reading is not evidence about the new one. Bump it when the
 *  anchors, the pointer shape or the closure rule change. */
export const DERIVATION_VERSION = 'required-context/1';

/** What the contract says a launch owes an item.
 *
 *  `required` is the only launch obligation. `conditional` is a read the
 *  profile itself made conditional — a legitimate load rule, shown because a
 *  conditional pointer at a path nothing answers to reads as nothing at all
 *  (H-3915). `advisory` is a directive no anchor classifies: it claims nothing
 *  about launch, so there is nothing to enforce, and the defect is the
 *  wording. */
export type ItemKind = 'required' | 'conditional' | 'advisory';

const KIND: Record<PointerKind, ItemKind> = { required: 'required', on_demand: 'conditional', unclassified: 'advisory' };

/** Strongest wins when one path is named twice. A rel that appears as a
 *  conditional read and again as a launch requirement is required: taking the
 *  first reading would silently drop the obligation. */
const STRENGTH: Record<ItemKind, number> = { required: 2, conditional: 1, advisory: 0 };

/** The exact bytes an entry route would hand over, identified so a later
 *  reading can say whether it is the same ones.
 *
 *  `empty` is its own state rather than a missing file: an empty body resolves
 *  to a real path, so a route that composed it would deliver nothing under a
 *  name that says it delivered something. */
export interface ContextSource {
  /** The absolute path that answered the name, or null when nothing did. */
  path: string | null;
  bytes: number | null;
  sha256: string | null;
  state: 'present' | 'empty' | 'unresolvable';
}

export interface ContractItem {
  /** As the constitution writes it, relative to the repo the constitution
   *  lives in. */
  rel: string;
  kind: ItemKind;
  /** `directive` — a sentence in the constitution names it. `chapter_index` —
   *  `of`'s own Chapters index lists it, so adding a chapter to an index
   *  changes the contract without anyone editing a profile. */
  via: 'directive' | 'chapter_index';
  of: string | null;
  sentence: string;
  source: ContextSource;
}

/** Every way a session can arrive. `summon` and `desk` are here to be declared
 *  unsupported: Helmo neither composes nor observes either.
 *
 *  `desk` was added because its absence was the gap, not an omission (H-3933
 *  increment 11b). The commissioning body names "non-roster and desk-route
 *  guarantees" explicitly, and this surface was silent about a desk session —
 *  neither supported nor declared unsupported. Silence is the state that let
 *  H-3896 run for 65 days: an obligation nothing composed, refused or observed
 *  read exactly like a seat that needed nothing. Declaring it unsupported is a
 *  statement about this runtime's reach, not a claim about what governs the
 *  route. */
export type EntryRoute = 'roster' | 'ad_hoc' | 'summon' | 'desk';

/** How the launch under examination was described, which decides what an
 *  undelivered body means (H-3912) — the two routes Helmo enforces.
 *
 *  'roster' — a `[loops.<seat>]` entry describes it. The declaration exists,
 *  it is the authority on what arrives, and a body it omits is a defect in it:
 *  refuse, naming the line that fixes it.
 *
 *  'ad_hoc' — the caller described the session itself: `rev session-spec
 *  --cwd --constitution`, the route the meetings room takes for a seat with no
 *  roster loop. There is no declaration to respect and no flag that could
 *  supply one, so the roster refusal arrives here with its remedy
 *  uncreatable and this route can only fail. The derivation has already
 *  resolved each required body's absolute path, so deliver it instead: the
 *  caller composes what `compose` returns. */
export type DeliveryRoute = Exclude<EntryRoute, 'summon' | 'desk'>;

export interface RouteRule {
  route: EntryRoute;
  /** Whether this installation configures this agent to arrive this way. */
  configured: boolean;
  /** What happens to a required body this route does not already carry.
   *  `unsupported` means Helmo does neither — not that nothing is required. */
  rule: 'refuse' | 'compose' | 'unsupported';
  note: string;
}

export interface RequiredContextContract {
  agent: string;
  /** The constitution the contract is derived from, with its own version: an
   *  edit to it can change what is required, so a receipt against the old
   *  contract version is not evidence about this one. */
  authority: ContextSource;
  derivation: string;
  /** The one string a receipt names: `DERIVATION_VERSION`, the authority's
   *  bytes, and every item's name, kind and source version. */
  version: string;
  items: ContractItem[];
  routes: RouteRule[];
  /** Why nothing could be derived, when nothing could. An UNKNOWN contract and
   *  an agent that requires nothing must never read the same. */
  unknown: string | null;
}

const ROUTE_NOTE: Record<EntryRoute, string> = {
  roster: 'A [loops.<agent>] entry declares what arrives. A required body it omits refuses the launch (rc 78, apparatus) naming the line that fixes it, rather than starting a half-instructed session.',
  ad_hoc: 'rev session-spec --cwd --constitution describes the session itself, so there is no declaration to correct: the launcher composes each required body it resolves, and refuses only one it cannot read (H-3912).',
  summon: 'Helmo does not serve the summon route. crew tools/summon-mcp/compose.mjs composes the bodies in its response and crew tools/context-check/delivery.mjs checks that it does; nothing here observes that delivery.',
  desk: 'Helmo does not serve a desk session: Arthur starts the host CLI himself in a working directory, so nothing here composes a required body, refuses a launch that omits one, or records what arrived. That route is governed by the repo\'s own AGENTS.md routing and its summon skill, and this runtime neither enforces nor observes them.',
};

const ROUTE_RULE: Record<EntryRoute, RouteRule['rule']> = { roster: 'refuse', ad_hoc: 'compose', summon: 'unsupported', desk: 'unsupported' };

function digest(text: string): ContextSource['sha256'] {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sourceOf(path: string | null, text: string | null): ContextSource {
  if (path === null || text === null) return { path, bytes: null, sha256: null, state: 'unresolvable' };
  const bytes = Buffer.byteLength(text, 'utf8');
  return { path, bytes, sha256: digest(text), state: bytes > 0 ? 'present' : 'empty' };
}

/** Closure of one constitution's declared items, in derivation order: each
 *  pointer, and after a required pointer that claims them, the chapters its
 *  body's own index lists.
 *
 *  Every kind is resolved, not only the required ones. A conditional read
 *  aimed at a path nothing answers to is the silent nothing H-3915 counted
 *  hundreds of, and it is invisible unless something looks. */
export function declaredItems(constitutionText: string, readNamed: InstructionIO['readNamed']): ContractItem[] {
  const items: ContractItem[] = [];
  const add = (item: ContractItem): ContractItem => {
    const seen = items.find((i) => i.rel === item.rel);
    if (!seen) { items.push(item); return item; }
    if (STRENGTH[item.kind] > STRENGTH[seen.kind]) { seen.kind = item.kind; seen.sentence = item.sentence; seen.via = item.via; seen.of = item.of; }
    return seen;
  };
  for (const p of pointers(constitutionText)) {
    const found = readNamed(p.path);
    const item = add({ rel: p.path, kind: KIND[p.kind], via: 'directive', of: null, sentence: p.sentence, source: sourceOf(found?.path ?? null, found?.text ?? null) });
    // Chapters are the transitive half of a claim only a required directive
    // makes, and a body nothing answered to has no index to read.
    if (item.kind !== 'required' || !p.chapters || !found) continue;
    for (const rel of chaptersOf(found.text)) {
      const chapter = readNamed(rel);
      add({ rel, kind: 'required', via: 'chapter_index', of: p.path, sentence: p.sentence, source: sourceOf(chapter?.path ?? null, chapter?.text ?? null) });
    }
  }
  return items;
}

/** The claim a launcher cannot honour, in the words it refuses with — or null
 *  when the item makes no such claim. One place, so the refusal and the Team
 *  surface's reading of the same item can never drift apart. */
export function itemProblem(item: ContractItem): string | null {
  if (item.kind !== 'required' || item.source.state !== 'unresolvable') return null;
  return item.via === 'chapter_index'
    ? `${item.rel}, listed in ${item.of}'s own Chapters index, cannot be read — the index claims a body that does not exist`
    : `required instruction ${item.rel} is named by the profile and no file answers to it above ${item.rel.split('/')[0]}/ — nothing can deliver it`;
}

/** The wording defect in a directive no anchor classifies, or null. It is not
 *  a refusal: the sentence claims nothing about launch, so there is nothing
 *  for a launcher to breach, and the fix is in the profile. */
export function itemAdvisory(item: ContractItem): string | null {
  if (item.kind !== 'advisory') return null;
  return `directive naming ${item.rel} matches no known load anchor, so nothing here says whether the launch must carry it — "${item.sentence}". `
    + 'Say "When you start, load …" for a body the launch must carry, or "At an assignment, read …" for one read on demand.';
}

function contractVersion(authority: ContextSource, items: ContractItem[]): string {
  const h = createHash('sha256').update(`${DERIVATION_VERSION}\n${authority.state}\t${authority.sha256 ?? '-'}`);
  for (const i of items) h.update(`\n${i.rel}\t${i.kind}\t${i.via}\t${i.source.state}\t${i.source.sha256 ?? '-'}`);
  return h.digest('hex').slice(0, 16);
}

/** The authoritative contract for one agent. `routes` are the ways this
 *  installation configures it to arrive; every route is listed either way, so
 *  a reader learns which are unsupported rather than inferring coverage from
 *  silence. */
export function contract(
  l: { name: string; constitution: string },
  io: InstructionIO = instructionIO(l.constitution),
  routes: EntryRoute[] = ['roster', 'ad_hoc'],
): RequiredContextContract {
  const path = resolve(l.constitution);
  const text = io.readText(path);
  const authority = sourceOf(path, text);
  // The caller's own pre-flight owns a missing constitution and says so more
  // precisely; nothing is derivable here, and claiming "nothing required" is
  // the one answer this file must never give.
  const unknown = text === null ? `constitution unreadable, so what ${l.name} is required to start with cannot be derived: ${l.constitution}` : null;
  const items = text === null ? [] : declaredItems(text, io.readNamed);
  return {
    agent: l.name,
    authority,
    derivation: DERIVATION_VERSION,
    version: contractVersion(authority, items),
    items,
    // Every route, listed either way, so a reader learns which are unsupported
    // rather than inferring coverage from silence. Adding one does NOT move
    // `version`, which is over the authority and the items: a receipt naming
    // an earlier contract is still evidence about the same required set.
    routes: (['roster', 'ad_hoc', 'summon', 'desk'] as EntryRoute[]).map((route) => ({
      route,
      configured: routes.includes(route),
      rule: ROUTE_RULE[route],
      note: ROUTE_NOTE[route],
    })),
    unknown,
  };
}

/** Closure of one constitution's required set, as the crew-side check states
 *  it: a projection of the contract, not a second derivation.
 *
 *  `problems` are required files nothing can deliver — a claim the launcher
 *  cannot honour. `unclassified` are sentences this cannot read as either
 *  form; they are reported rather than treated as requirements, because
 *  inferring a requirement from prose would be a guess, and a guess is what
 *  the pointer already was. */
export function requiredFor(constitutionText: string, readNamed: InstructionIO['readNamed']): { required: { rel: string; path: string }[]; problems: string[]; unclassified: string[] } {
  const items = declaredItems(constitutionText, readNamed);
  return {
    required: items.filter((i) => i.kind === 'required' && i.source.path !== null).map((i) => ({ rel: i.rel, path: i.source.path! })),
    problems: items.map(itemProblem).filter((p): p is string => p !== null),
    unclassified: items.map(itemAdvisory).filter((a): a is string => a !== null),
  };
}

/** What the contract claims against what one launch composes.
 *
 *  `failures` refuse the launch. They are the claims the launcher cannot
 *  honour: a sentence that says unconditionally what the session starts with,
 *  and a composition that does not carry it — or, on the ad-hoc route, a
 *  required body that cannot be resolved or read at all, which no route can
 *  deliver.
 *
 *  `compose` is only ever non-empty on the ad-hoc route: the absolute paths
 *  the caller must add to its composition, in derivation order.
 *
 *  `advisories` do not refuse. crew's delivery.mjs treats the same wording as
 *  a hard failure for a reason of scope: it runs in estate CI, over a governed
 *  corpus, where going red costs a check and not a fleet. Refusing it here
 *  would stop seats in every installation that adopts a release — the GP
 *  roster has five whose profiles name a doctrine file in prose of their own,
 *  and none of them is a seat this incident is about. */
export function enforce(
  c: RequiredContextContract,
  route: DeliveryRoute,
  supplied: Iterable<string>,
): { failures: string[]; advisories: string[]; compose: string[] } {
  if (c.unknown) return { failures: [c.unknown], advisories: [], compose: [] };
  const has = new Set([...supplied].map((s) => resolve(s)));
  const failures: string[] = [];
  const compose: string[] = [];
  for (const item of c.items) {
    const problem = itemProblem(item);
    if (problem) { failures.push(`${c.agent}: ${problem}`); continue; }
    if (item.kind !== 'required') continue;
    const path = item.source.path!;
    if (has.has(path)) {
      if (item.source.state === 'empty') {
        failures.push(`${c.agent}: required instruction ${item.rel} is ${route === 'roster' ? 'named in the roster' : 'composed for this session'} and is missing or empty: ${path}`);
      }
      continue;
    }
    if (route === 'ad_hoc') {
      // An empty body is the one thing this route cannot fix for itself: the
      // ancestor walk reads it as present, so composing it would deliver
      // nothing under a name that says it delivered something.
      if (item.source.state === 'present') compose.push(path);
      else failures.push(`${c.agent}: required instruction ${item.rel} resolves to ${path}, which is empty — this session is described ad hoc, so there is no other body it could be given. Write that file.`);
      continue;
    }
    failures.push(
      `${c.agent}: required instruction ${item.rel} is not delivered — the profile says the session starts with it, and the launch composes only ${[...has].join(', ')}. ` +
      `Add "${path}" to [loops.${c.agent}] skills in the roster.`,
    );
  }
  return { failures, advisories: c.items.map(itemAdvisory).filter((a): a is string => a !== null).map((a) => `${c.agent}: ${a}`), compose };
}

/** The launcher's question, answered from the contract rather than beside it.
 *
 *  The contract comes back with the answer so a caller that wants to RECORD
 *  which reading it enforced does not derive it a second time: two derivations
 *  milliseconds apart could disagree across an edit, and then the record would
 *  name a version the refusal was never taken against. */
export function instructionDeliveryReport(
  l: { name: string; constitution: string; skills?: string[] },
  io: InstructionIO = instructionIO(l.constitution),
  route: DeliveryRoute = 'roster',
): { failures: string[]; advisories: string[]; compose: string[]; contract: RequiredContextContract } {
  const c = contract(l, io, [route]);
  return { ...enforce(c, route, [l.constitution, ...(l.skills ?? [])]), contract: c };
}

// ---------------------------------------------------------------------------
// What a launch record keeps of the contract
// ---------------------------------------------------------------------------

/** The contract as a launch records it, so a later reading can say WHICH
 *  reading of policy that launch's evidence is about (R-57).
 *
 *  A receipt that kept only the version string could say "the contract moved"
 *  and nothing more. Keeping each item's name, kind and source digest as the
 *  launch saw them lets the join name the body that moved, without needing the
 *  old contract re-derived from files that have since changed — which is not
 *  possible at all once one of them is edited.
 *
 *  It is deliberately NOT the whole contract: the sentences and the route notes
 *  are prose that would be copied into every launch record for a seat, and a
 *  receipt is written once per iteration. What the join needs is identity. */
export interface RecordedContract {
  version: string;
  derivation: string;
  /** The route this launch arrived by, because what an undelivered body means
   *  depends on it (H-3912). */
  route: DeliveryRoute;
  authority: { path: string | null; sha256: string | null; state: ContextSource['state'] };
  items: {
    rel: string;
    kind: ItemKind;
    via: ContractItem['via'];
    path: string | null;
    sha256: string | null;
    state: ContextSource['state'];
  }[];
  /** Carried so a launch under an underivable contract never reads, later, as
   *  a launch that required nothing. */
  unknown: string | null;
}

export function recordContract(c: RequiredContextContract, route: DeliveryRoute): RecordedContract {
  return {
    version: c.version,
    derivation: c.derivation,
    route,
    authority: { path: c.authority.path, sha256: c.authority.sha256, state: c.authority.state },
    items: c.items.map((i) => ({ rel: i.rel, kind: i.kind, via: i.via, path: i.source.path, sha256: i.source.sha256, state: i.source.state })),
    unknown: c.unknown,
  };
}
