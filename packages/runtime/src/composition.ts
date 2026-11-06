// Versioned agent composition (GP H-2520, R-66): a seat's context as pinned
// layers with a recorded upgrade and rollback, instead of whatever its source
// files say at the moment it launches.
//
// `systemPrompt` composes the roster's constitution and skills live from disk,
// so a shared definition edited for one consumer reaches every consumer at its
// next launch, and nothing records which version a seat was meant to carry.
// A lock file names the layers — the shared definition and each local
// amendment — pins each to a commit of the repository they live in, and says
// why each is included and what each overrides. `upgrade` writes the effective
// files the roster points at; `rollback` writes the previous release back.
//
// The composer writes FILES rather than changing the launch path, on purpose:
// required-context, context-coverage, startup receipts, context-trace and the
// Team page all read the roster's paths, so pointing the roster at the
// effective files keeps every one of them true with no change. A pinned seat
// is one whose roster paths are this lock's outputs; `inspect` says whether
// that holds.
//
// What this refuses rather than guesses:
//   - a source missing at the target commit, or uncommitted changes to one —
//     pinning a commit would silently drop the uncommitted text;
//   - an output whose bytes no longer match the release that wrote it — a
//     hand edit would be overwritten, so it belongs in a local layer;
//   - an upstream section a local layer overrides that changed or vanished
//     since the pin, until the operator accepts it by name;
//   - a `## ` section defined by two layers with no override saying which wins;
//   - a layer under a declared memory root — private memory has an owner and
//     is read by that owner, never composed into a prompt.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const COMPOSITION_FORMAT = 'composition/1';
export const CROSS_REPO_COMPOSITION_FORMAT = 'composition/2';

export interface Override {
  /** The layer whose section this one replaces. */
  layer: string;
  /** The heading exactly as written, e.g. `## Home`. */
  section: string;
  reason: string;
}

export interface Layer {
  id: string;
  /** Optional repository, relative to the lock directory (composition/2). */
  repo?: string;
  /** Repository-relative path of the source. */
  source: string;
  /** `constitution` is the profile Rev composes first; each `skill` follows it. */
  role: 'constitution' | 'skill';
  /** `upstream` is shared with other consumers; `local` belongs to this one. */
  kind: 'upstream' | 'local';
  owner: string;
  reason: string;
  overrides?: Override[];
}

export interface Pin { commit: string; sha256: string; repo?: string }
export interface Output { layer: string; path: string; sha256: string }

export interface Release {
  n: number;
  at: string;
  ticket?: string;
  pins: Record<string, Pin>;
  /** `<layer>>${target}#<section>` → sha256 of the upstream section accepted. */
  accepted: Record<string, string>;
  outputs: Output[];
}

export interface Lock {
  format: string;
  consumer: string;
  purpose?: string;
  /** The git repository the sources live in, relative to the lock's directory. */
  repo: string;
  /** Where the effective files go, relative to the lock's directory. */
  output_dir: string;
  memory?: { path: string; owner: string }[];
  layers: Layer[];
  release: Release | null;
  history: Release[];
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export class CompositionRefused extends Error {
  constructor(readonly problems: string[]) {
    super(`composition refused:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

// ---- reading the lock and its repository --------------------------------

export function readLock(lockPath: string): Lock {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as Lock;
  if (![COMPOSITION_FORMAT, CROSS_REPO_COMPOSITION_FORMAT].includes(lock.format)) throw new CompositionRefused([`${lockPath} is format ${String(lock.format)}, this reader knows ${COMPOSITION_FORMAT} and ${CROSS_REPO_COMPOSITION_FORMAT}`]);
  if (lock.format === COMPOSITION_FORMAT && lock.layers.some((l) => l.repo !== undefined)) throw new CompositionRefused(['per-layer repositories require composition/2; older readers would silently use the default repository']);
  lock.history ??= [];
  lock.release ??= null;
  return lock;
}

function paths(lockPath: string, lock: Lock) {
  const base = dirname(resolve(lockPath));
  // The repository's top level, so a `repo` naming a subdirectory still
  // reads sources by their repository-relative paths.
  const named = resolve(base, lock.repo);
  const top = tryGit(named, 'rev-parse', '--show-toplevel');
  if (!top) throw new CompositionRefused([`${named} is not inside a git repository`]);
  const repo = top.trim();
  const outDir = resolve(base, lock.output_dir);
  return { base, repo, outDir };
}

function layerRepo(lockPath: string, lock: Lock, layer: Layer, pin?: Pin): string {
  return paths(lockPath, { ...lock, repo: pin?.repo ?? layer.repo ?? lock.repo }).repo;
}

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function tryGit(repo: string, ...args: string[]): string | null {
  try { return git(repo, ...args); } catch { return null; }
}

/** A source's bytes at a commit, or null when it is not there. */
function atCommit(repo: string, commit: string, source: string): string | null {
  return tryGit(repo, 'show', `${commit}:${source}`);
}

function resolveCommit(repo: string, ref: string): string {
  const c = tryGit(repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  if (!c) throw new CompositionRefused([`${ref} is not a commit in ${repo}`]);
  return c.trim();
}

// ---- sections ------------------------------------------------------------

/** `## ` sections of a markdown file: heading → its text through the line
 *  before the next `## ` heading (or the end). Text before the first is not a
 *  section and cannot be overridden. */
export function sections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = text.split('\n');
  let head: string | null = null;
  let buf: string[] = [];
  const flush = () => { if (head !== null) out.set(head, buf.join('\n')); };
  for (const line of lines) {
    if (/^## \S/.test(line)) { flush(); head = line.trimEnd(); buf = [line]; } else if (head !== null) buf.push(line);
  }
  flush();
  return out;
}

function withoutSections(text: string, drop: Set<string>): string {
  if (!drop.size) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let dropping = false;
  for (const line of lines) {
    if (/^## \S/.test(line)) dropping = drop.has(line.trimEnd());
    if (!dropping) kept.push(line);
  }
  return kept.join('\n');
}

const acceptKey = (layer: string, o: Override): string => `${layer}>${o.layer}#${o.section}`;

// ---- composing -----------------------------------------------------------

export interface Composed {
  outputs: { layer: string; path: string; text: string; sha256: string }[];
  /** acceptKey → sha of the upstream section as composed. */
  sectionShas: Record<string, string>;
  problems: string[];
}

/** The pure step: layer texts in, effective files out. `outputPath` names each
 *  layer's file; the constitution keeps its source's file name so the seat's
 *  profile still reads as a profile. */
export function compose(lock: Lock, texts: Record<string, string | null>, outDir: string): Composed {
  const problems: string[] = [];
  const ids = new Set(lock.layers.map((l) => l.id));
  const constitutions = lock.layers.filter((l) => l.role === 'constitution');
  if (constitutions.length !== 1 || lock.layers[0]?.role !== 'constitution') problems.push('a composition has exactly one constitution layer, listed first: Rev composes the constitution, then each skill in order');
  for (const m of lock.memory ?? []) {
    for (const l of lock.layers) {
      if (l.source === m.path || l.source.startsWith(m.path.replace(/\/?$/, '/'))) problems.push(`layer ${l.id} (${l.source}) is under ${m.owner}'s memory root ${m.path}; memory is read by its owner, never composed`);
    }
  }
  const drops = new Map<string, Set<string>>();
  const sectionShas: Record<string, string> = {};
  const claimed = new Map<string, string>();
  for (const l of lock.layers) {
    if (texts[l.id] === null || texts[l.id] === undefined) problems.push(`layer ${l.id}: ${l.source} is missing at its pinned version`);
    for (const o of l.overrides ?? []) {
      if (!ids.has(o.layer)) { problems.push(`layer ${l.id} overrides ${o.section} of ${o.layer}, which is not a layer here`); continue; }
      if (!o.reason?.trim()) problems.push(`layer ${l.id}'s override of ${o.layer} ${o.section} gives no reason`);
      const key = `${o.layer}#${o.section}`;
      if (claimed.has(key)) problems.push(`${o.section} of ${o.layer} is overridden by both ${claimed.get(key)} and ${l.id}; one layer must win on the record`);
      claimed.set(key, l.id);
      const target = texts[o.layer];
      if (target == null) continue;
      const sec = sections(target).get(o.section);
      if (sec === undefined) { problems.push(`layer ${l.id} overrides ${o.section} of ${o.layer}, and ${o.layer} has no such section at its pinned version`); continue; }
      sectionShas[acceptKey(l.id, o)] = sha(sec);
      if (!drops.has(o.layer)) drops.set(o.layer, new Set());
      drops.get(o.layer)!.add(o.section);
    }
  }
  // A section two layers both define, with no override choosing, is
  // ambiguous: the model would read both and pick one itself.
  const seen = new Map<string, string>();
  for (const l of lock.layers) {
    const t = texts[l.id];
    if (t == null) continue;
    for (const head of sections(t).keys()) {
      if (drops.get(l.id)?.has(head)) continue;
      const other = seen.get(head);
      if (other) problems.push(`${head} is defined by both ${other} and ${l.id}; declare an override saying which wins, or rename one`);
      else seen.set(head, l.id);
    }
  }
  const outputs: Composed['outputs'] = [];
  const names = new Set<string>();
  for (const l of lock.layers) {
    const t = texts[l.id];
    if (t == null) continue;
    const name = l.role === 'constitution' ? basename(l.source) : `${l.id}.md`;
    if (names.has(name)) problems.push(`two layers would write ${name}`);
    names.add(name);
    const text = withoutSections(t, drops.get(l.id) ?? new Set());
    outputs.push({ layer: l.id, path: join(outDir, name), text, sha256: sha(text) });
  }
  return { outputs, sectionShas, problems };
}

// ---- inspect -------------------------------------------------------------

export interface LayerReading {
  id: string;
  repo: string;
  source: string;
  kind: Layer['kind'];
  role: Layer['role'];
  owner: string;
  reason: string;
  pinned: (Pin & { subject: string | null }) | null;
  /** Commits touching the source since its pin, newest first. */
  ahead: string[];
  /** The working tree differs from the source's last commit. */
  uncommitted: boolean;
  overrides: (Override & { state: 'accepted' | 'moved' | 'missing' | 'unpinned' })[];
}

export interface OutputReading { layer: string; path: string; recorded: string; state: 'intact' | 'hand_edited' | 'missing' }

export interface Inspection {
  lock: string;
  consumer: string;
  purpose: string | null;
  repo: string;
  release: { n: number; at: string; ticket: string | null } | null;
  previous: number | null;
  layers: LayerReading[];
  outputs: OutputReading[];
  /** The roster paths Rev will compose from, in order, when known. */
  roster: { expected: string[]; actual: string[] | null; delivers: boolean | null };
  memory: { path: string; owner: string }[];
  state: 'current' | 'upgrade_available' | 'broken' | 'unreleased';
  findings: string[];
}

export function inspect(lockPath: string, roster?: { constitution: string; skills?: string[] }): Inspection {
  const lock = readLock(lockPath);
  const { repo } = paths(lockPath, lock);
  const rel = lock.release;
  const findings: string[] = [];
  let brokenPin = false;
  const layers: LayerReading[] = lock.layers.map((l) => {
    const sourceRepo = layerRepo(lockPath, lock, l);
    const pin = rel?.pins[l.id] ?? null;
    const pinnedRepo = pin ? layerRepo(lockPath, lock, l, pin) : sourceRepo;
    const pinnedText = pin ? atCommit(pinnedRepo, pin.commit, l.source) : null;
    if (pin && (pinnedRepo !== sourceRepo || pinnedText === null || sha(pinnedText) !== pin.sha256)) {
      brokenPin = true;
      findings.push(`layer ${l.id}: repository changed or pinned source is unavailable; restore its repository or upgrade`);
    }
    const ahead = pin ? (tryGit(sourceRepo, 'log', '--format=%h %s', `${pin.commit}..HEAD`, '--', l.source) ?? '').split('\n').filter(Boolean) : [];
    const uncommitted = git(sourceRepo, 'status', '--porcelain', '--', l.source).trim() !== '';
    const currentText = atCommit(sourceRepo, 'HEAD', l.source);
    if (pin && (currentText === null || sha(currentText) !== pin.sha256) && !ahead.length) ahead.push('source differs from its pin at HEAD');
    // The commit that last changed the source as pinned, which is the version
    // a reader wants named — not the commit the pin happened to be taken at.
    const subject = pin ? (tryGit(pinnedRepo, 'log', '-1', '--format=%h %s', pin.commit, '--', l.source) ?? '').trim() || null : null;
    const overrides = (l.overrides ?? []).map((o) => {
      if (!pin || !rel) return { ...o, state: 'unpinned' as const };
      const target = lock.layers.find((x) => x.id === o.layer);
      const now = target ? atCommit(layerRepo(lockPath, lock, target), 'HEAD', target.source) : null;
      const sec = now === null ? undefined : sections(now).get(o.section);
      if (sec === undefined) return { ...o, state: 'missing' as const };
      return { ...o, state: rel.accepted[acceptKey(l.id, o)] === sha(sec) ? 'accepted' as const : 'moved' as const };
    });
    return { id: l.id, repo: sourceRepo, source: l.source, kind: l.kind, role: l.role, owner: l.owner, reason: l.reason, pinned: pin && { ...pin, subject }, ahead, uncommitted, overrides };
  });
  const outputs: OutputReading[] = (rel?.outputs ?? []).map((o) => {
    const abs = resolve(dirname(resolve(lockPath)), o.path);
    const state = !existsSync(abs) ? 'missing' : sha(readFileSync(abs, 'utf8')) === o.sha256 ? 'intact' : 'hand_edited';
    return { layer: o.layer, path: abs, recorded: o.sha256, state };
  });
  for (const o of outputs) if (o.state !== 'intact') findings.push(`${o.path} is ${o.state.replace('_', '-')}: it no longer holds release ${rel!.n}'s bytes`);
  for (const l of layers) {
    if (l.ahead.length) findings.push(`${l.source} has ${l.ahead.length} commit(s) since its pin; upgrade to carry them`);
    if (l.uncommitted) findings.push(`${l.source} has uncommitted changes, which no release can carry until they are committed`);
    for (const o of l.overrides) if (o.state === 'moved' || o.state === 'missing') findings.push(`${l.id}'s override of ${o.layer} ${o.section}: upstream section ${o.state} since it was accepted`);
  }
  const expected = [...outputs].map((o) => o.path);
  const actual = roster ? [roster.constitution, ...(roster.skills ?? [])].map((p) => resolve(p)) : null;
  const delivers = actual ? expected.length === actual.length && expected.every((p, i) => p === actual[i]) : null;
  if (delivers === false) findings.push(`the roster for ${lock.consumer} composes ${actual!.join(', ')}, not this lock's outputs; the pin does not reach its sessions`);
  const state = !rel ? 'unreleased'
    : brokenPin || outputs.some((o) => o.state !== 'intact') || delivers === false ? 'broken'
    : layers.some((l) => l.uncommitted || l.ahead.length || l.overrides.some((o) => o.state !== 'accepted')) ? 'upgrade_available' : 'current';
  return {
    lock: resolve(lockPath), consumer: lock.consumer, purpose: lock.purpose ?? null, repo,
    release: rel && { n: rel.n, at: rel.at, ticket: rel.ticket ?? null },
    previous: lock.history.at(-1)?.n ?? null,
    layers, outputs, roster: { expected, actual, delivers }, memory: lock.memory ?? [], state, findings,
  };
}

export function renderInspection(r: Inspection): string {
  const out: string[] = [];
  out.push(`${r.consumer}: ${r.state.replace('_', ' ')}${r.release ? ` — release ${r.release.n} (${r.release.at}${r.release.ticket ? `, ${r.release.ticket}` : ''})` : ''}${r.previous !== null ? `; rollback restores release ${r.previous}` : '; nothing to roll back to'}`);
  if (r.purpose) out.push(r.purpose);
  out.push(`lock ${r.lock}`, `sources in ${r.repo}`, '', 'Layers, in the order Rev composes them:');
  for (const l of r.layers) {
    out.push(`  ${l.id} — ${l.role}, ${l.kind}, owner ${l.owner}`);
    out.push(`    source  ${l.source} (in ${l.repo})`);
    out.push(`    pinned  ${l.pinned ? `at ${l.pinned.commit.slice(0, 12)}, sha256 ${l.pinned.sha256.slice(0, 12)}; last changed by ${l.pinned.subject ?? 'an unknown commit'}` : 'not yet'}`);
    out.push(`    why     ${l.reason}`);
    for (const o of l.overrides) out.push(`    overrides ${o.layer} ${o.section} [${o.state}] — ${o.reason}`);
    if (l.ahead.length) out.push(`    since pin: ${l.ahead.join('; ')}`);
    if (l.uncommitted) out.push('    working tree: uncommitted changes');
  }
  out.push('', 'Effective files:');
  for (const o of r.outputs) out.push(`  ${o.path} [${o.state}] sha256 ${o.recorded.slice(0, 12)}`);
  if (r.roster.actual) out.push('', r.roster.delivers ? 'Roster: composes exactly these files, in this order — the next session receives this release.' : `Roster: composes ${r.roster.actual.join(', ')} — NOT this release.`);
  if (r.memory.length) out.push('', 'Memory (never composed; read by its owner):', ...r.memory.map((m) => `  ${m.path} — ${m.owner}`));
  if (r.findings.length) out.push('', 'Findings:', ...r.findings.map((f) => `  - ${f}`));
  return out.join('\n');
}

// ---- upgrade and rollback ------------------------------------------------

export interface Change { release: number; from: number | null; changed: { layer: string; from: string | null; to: string }[]; unchanged: boolean; outputs: Output[] }

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function relOut(lockPath: string, abs: string): string {
  const r = relative(dirname(resolve(lockPath)), abs);
  return isAbsolute(r) ? abs : r;
}

function guardOutputs(lockPath: string, lock: Lock): string[] {
  const problems: string[] = [];
  for (const o of lock.release?.outputs ?? []) {
    const abs = resolve(dirname(resolve(lockPath)), o.path);
    if (existsSync(abs) && sha(readFileSync(abs, 'utf8')) !== o.sha256) problems.push(`${abs} was edited by hand after release ${lock.release!.n}; move that text into a local layer (or restore the file) so it is not overwritten`);
  }
  return problems;
}

/** Re-pin every layer to `to` (default HEAD) and write the effective files.
 *  Upstream and local layers are pinned alike: a local amendment is preserved
 *  because it is its own committed source, never text spliced into another. */
export function upgrade(lockPath: string, opts: { to?: string; accept?: string[]; ticket?: string; now?: Date } = {}): Change {
  const lock = readLock(lockPath);
  const { repo, outDir } = paths(lockPath, lock);
  if (opts.to && lock.layers.some((l) => layerRepo(lockPath, lock, l) !== repo)) throw new CompositionRefused(['--to is ambiguous across repositories; use their checked-out HEADs for a cross-repository upgrade']);
  const problems = guardOutputs(lockPath, lock);
  const texts: Record<string, string | null> = {};
  const pins: Record<string, Pin> = {};
  for (const l of lock.layers) {
    const sourceRepo = layerRepo(lockPath, lock, l);
    const to = resolveCommit(sourceRepo, opts.to ?? 'HEAD');
    texts[l.id] = atCommit(sourceRepo, to, l.source);
    pins[l.id] = { commit: to, sha256: sha(texts[l.id] ?? ''), ...(lock.format === CROSS_REPO_COMPOSITION_FORMAT ? { repo: relative(realpathSync(dirname(resolve(lockPath))), sourceRepo) || '.' } : {}) };
    if (git(sourceRepo, 'status', '--porcelain', '--', l.source).trim()) problems.push(`${l.source} has uncommitted changes; commit them first, or they would be left out of the release`);
  }
  const c = compose(lock, texts, outDir);
  problems.push(...c.problems);
  const accept = new Set(opts.accept ?? []);
  const accepted: Record<string, string> = {};
  for (const l of lock.layers) for (const o of l.overrides ?? []) {
    const key = acceptKey(l.id, o);
    const now = c.sectionShas[key];
    if (now === undefined) continue;
    const before = lock.release?.accepted[key];
    if (before === undefined || before === now || accept.has(`${o.layer}:${o.section}`) || accept.has(key)) accepted[key] = now;
    else problems.push(`${o.layer} ${o.section}, which ${l.id} overrides, changed upstream since release ${lock.release!.n}; read the change, then upgrade with --accept '${o.layer}:${o.section}' if the override still stands`);
  }
  if (problems.length) throw new CompositionRefused(problems);
  const outputs: Output[] = c.outputs.map((o) => ({ layer: o.layer, path: relOut(lockPath, o.path), sha256: o.sha256 }));
  const prev = lock.release;
  const changed = lock.layers.flatMap((l) => {
    const from = prev?.pins[l.id]?.sha256 ?? null;
    const toSha = sha(texts[l.id]!);
    return from === toSha ? [] : [{ layer: l.id, from, to: toSha }];
  });
  const sameOutputs = !!prev && prev.outputs.length === outputs.length && prev.outputs.every((o, i) => o.sha256 === outputs[i]!.sha256 && o.path === outputs[i]!.path);
  const sameRepos = !!prev && lock.layers.every((l) => prev.pins[l.id]?.repo === pins[l.id]?.repo);
  if (prev && sameOutputs && !changed.length && sameRepos) return { release: prev.n, from: prev.n, changed: [], unchanged: true, outputs: prev.outputs };
  const release: Release = {
    n: (prev?.n ?? 0) + 1,
    at: (opts.now ?? new Date()).toISOString(),
    ...(opts.ticket ? { ticket: opts.ticket } : {}),
    pins,
    accepted,
    outputs,
  };
  for (const o of c.outputs) write(o.path, o.text);
  write(resolve(lockPath), `${JSON.stringify({ ...lock, release, history: prev ? [...lock.history, prev] : lock.history }, null, 2)}\n`);
  return { release: release.n, from: prev?.n ?? null, changed, unchanged: false, outputs };
}

/** Write the previous release's effective files back, byte for byte, from the
 *  commits it pinned, and make it current again. Refuses rather than writes
 *  anything that would not reproduce the recorded bytes. */
export function rollback(lockPath: string): Change {
  const lock = readLock(lockPath);
  const { outDir } = paths(lockPath, lock);
  const prev = lock.history.at(-1);
  if (!lock.release || !prev) throw new CompositionRefused(['there is no previous release to roll back to']);
  const problems = guardOutputs(lockPath, lock);
  const texts: Record<string, string | null> = {};
  for (const l of lock.layers) {
    const pin = prev.pins[l.id];
    texts[l.id] = pin ? atCommit(layerRepo(lockPath, lock, l, pin), pin.commit, l.source) : null;
    if (!pin) problems.push(`release ${prev.n} has no pin for layer ${l.id}; the layer list changed since, so restore the lock from git history instead`);
  }
  const c = compose(lock, texts, outDir);
  problems.push(...c.problems);
  for (const o of prev.outputs) {
    const got = c.outputs.find((x) => x.layer === o.layer);
    if (!got || got.sha256 !== o.sha256) problems.push(`layer ${o.layer} does not recompose to release ${prev.n}'s recorded bytes`);
  }
  if (problems.length) throw new CompositionRefused(problems);
  for (const o of c.outputs) write(o.path, o.text);
  const undone = lock.release;
  write(resolve(lockPath), `${JSON.stringify({ ...lock, release: prev, history: lock.history.slice(0, -1), rolled_back: [...((lock as Lock & { rolled_back?: Release[] }).rolled_back ?? []), undone] }, null, 2)}\n`);
  return { release: prev.n, from: undone.n, changed: lock.layers.flatMap((l) => (undone.pins[l.id]?.sha256 === prev.pins[l.id]?.sha256 ? [] : [{ layer: l.id, from: undone.pins[l.id]?.sha256 ?? null, to: prev.pins[l.id]!.sha256 }])), unchanged: false, outputs: prev.outputs };
}

export function renderChange(c: Change, verb: 'upgrade' | 'rollback'): string {
  if (c.unchanged) return `release ${c.release} already carries these sources; nothing written`;
  const head = verb === 'rollback' ? `rolled back from release ${c.from} to release ${c.release}` : c.from === null ? `first release ${c.release} written` : `release ${c.from} → ${c.release}`;
  return [head, ...c.changed.map((x) => `  ${x.layer}: ${x.from ? x.from.slice(0, 12) : 'new'} → ${x.to.slice(0, 12)}`), ...c.outputs.map((o) => `  wrote ${o.path} sha256 ${o.sha256.slice(0, 12)}`)].join('\n');
}
