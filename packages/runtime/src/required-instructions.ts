// What a seat's constitution says it starts with, and whether the launcher is
// actually handing it over (H-3896).
//
// `systemPrompt` composes exactly the constitution plus each roster skill,
// whole. So a profile sentence like "When you start, load crew
// `doctrine/leadership.md` and the chapters it lists" delivers nothing unless
// the roster NAMES that file: the requirement is prose in one place and the
// delivery is configuration in another, and for every launch before
// 2026-10-31 the two disagreed with nothing going red. `context-coverage`
// could not catch it either — it proves what WAS composed arrived and has no
// notion of what was REQUIRED.
//
// This closes that by deriving the requirement from the same bytes the
// launcher already reads. The constitution is the authority on what the
// session needs; the roster is only how it arrives. When they disagree the
// launch is refused with the exact line that fixes it, rather than running a
// half-instructed agent and leaving the gap to be counted afterwards.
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
import { existsSync, readFileSync, statSync } from 'node:fs';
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

/** The sentence a pointer sits in, normalised. Sentences carry the anchor, so
 *  a profile with two directives in one paragraph classifies each on its own
 *  words rather than on the paragraph's. */
function sentenceAround(text: string, index: number): string {
  const before = text.slice(0, index);
  const start = Math.max(before.lastIndexOf('. '), before.lastIndexOf('\n\n'));
  const after = text.slice(index);
  const end = after.indexOf('. ');
  return text.slice(start < 0 ? 0 : start + 1, end < 0 ? text.length : index + end + 1).replace(/\s+/g, ' ').trim();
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
  /** Non-empty and readable: the same bar the apparatus pre-flight applies. */
  delivered(path: string): boolean;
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
  return {
    readText,
    readNamed: namedReader(constitution, readText),
    delivered: (path) => existsSync(path) && statSync(path).size > 0,
  };
}

/** Closure of one constitution's required set: each unconditional pointer,
 *  plus the chapters of any pointer whose sentence claims them.
 *
 *  `problems` are required files nothing can deliver — a claim the launcher
 *  cannot honour. `unclassified` are sentences this cannot read as either
 *  form; they are reported rather than treated as requirements, because
 *  inferring a requirement from prose would be a guess, and a guess is what
 *  the pointer already was. */
export function requiredFor(constitutionText: string, readNamed: InstructionIO['readNamed']): { required: { rel: string; path: string }[]; problems: string[]; unclassified: string[] } {
  const required: { rel: string; path: string }[] = [];
  const problems: string[] = [];
  const unclassified: string[] = [];
  const add = (rel: string): string | null => {
    const found = readNamed(rel);
    if (!found) return null;
    if (!required.some((r) => r.rel === rel)) required.push({ rel, path: found.path });
    return found.text;
  };
  for (const p of pointers(constitutionText)) {
    if (p.kind === 'unclassified') {
      unclassified.push(`directive naming ${p.path} matches no known load anchor, so nothing here says whether the launch must carry it — "${p.sentence}". Say "When you start, load …" for a body the launch must carry, or "At an assignment, read …" for one read on demand.`);
      continue;
    }
    if (p.kind !== 'required') continue;
    const text = add(p.path);
    if (text === null) {
      problems.push(`required instruction ${p.path} is named by the profile and no file answers to it above ${p.path.split('/')[0]}/ — nothing can deliver it`);
      continue;
    }
    if (!p.chapters) continue;
    for (const chapter of chaptersOf(text)) {
      if (add(chapter) === null) problems.push(`${chapter}, listed in ${p.path}'s own Chapters index, cannot be read — the index claims a body that does not exist`);
    }
  }
  return { required, problems, unclassified };
}

/** How the launch under examination was described, which decides what an
 *  undelivered body means (H-3912).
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
export type DeliveryRoute = 'roster' | 'ad_hoc';

/** What the constitution claims against what the launch composes.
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
 *  `advisories` do not. An unclassifiable directive makes no claim about
 *  launch, so there is nothing for the launcher to honour or breach — the
 *  defect is the wording, and wording is fixed where it lives, in the profile,
 *  before any launch. crew's delivery.mjs treats it as a hard failure for
 *  exactly that reason: it runs in estate CI, over a governed corpus, where
 *  going red costs a check and not a fleet. Refusing it here instead would
 *  stop seats in every installation that adopts a release — the GP roster has
 *  five whose profiles name a doctrine file in prose of their own, and none of
 *  them is a seat this incident is about. */
export function instructionDeliveryReport(
  l: { name: string; constitution: string; skills?: string[] },
  io: InstructionIO = instructionIO(l.constitution),
  route: DeliveryRoute = 'roster',
): { failures: string[]; advisories: string[]; compose: string[] } {
  const text = io.readText(resolve(l.constitution));
  if (text === null) {
    // The caller's own pre-flight owns a missing constitution and says so
    // more precisely; nothing is derivable here, and claiming "delivered" is
    // the one answer this file must never give.
    return { failures: [`constitution unreadable, so what ${l.name} is required to start with cannot be derived: ${l.constitution}`], advisories: [], compose: [] };
  }
  const { required, problems, unclassified } = requiredFor(text, io.readNamed);
  const failures = problems.map((p) => `${l.name}: ${p}`);
  const advisories = unclassified.map((u) => `${l.name}: ${u}`);
  const supplied = new Set([resolve(l.constitution), ...(l.skills ?? []).map((s) => resolve(s))]);
  const compose: string[] = [];
  for (const { rel, path } of required) {
    if (supplied.has(resolve(path))) {
      if (!io.delivered(path)) {
        failures.push(`${l.name}: required instruction ${rel} is ${route === 'roster' ? 'named in the roster' : 'composed for this session'} and is missing or empty: ${path}`);
      }
      continue;
    }
    if (route === 'ad_hoc') {
      // An empty body is the one thing this route cannot fix for itself: the
      // ancestor walk reads it as present, so composing it would deliver
      // nothing under a name that says it delivered something.
      if (io.delivered(path)) compose.push(path);
      else failures.push(`${l.name}: required instruction ${rel} resolves to ${path}, which is empty — this session is described ad hoc, so there is no other body it could be given. Write that file.`);
      continue;
    }
    failures.push(
      `${l.name}: required instruction ${rel} is not delivered — the profile says the session starts with it, and the launch composes only ${[...supplied].join(', ')}. ` +
      `Add "${path}" to [loops.${l.name}] skills in the roster.`,
    );
  }
  return { failures, advisories, compose };
}
