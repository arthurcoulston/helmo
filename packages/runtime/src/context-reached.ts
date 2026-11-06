// Whether a named source REACHED a session, how much of it, and which version
// (GP H-2518, R-64).
//
// Three readers already exist and each answers half of this question.
// startup-context says what a launch was HANDED and stops at the first call.
// context-trace and context-query say what every call's context held,
// including what each tool result was ACQUIRED from. Neither joins a source to
// a session. "Did the run that wrote Prime's memory read
// `skills/memory-writing.md` first, and how much of the file it was writing
// did it see?" could be answered only by reading every command by hand. A
// `cat` sat inside a five-part compound command, a `tail -30` read as a read
// of the file, and a nil `--find` gave no sign of what the nil was worth.
//
// This module is that join and nothing more. It parses no record of its own:
// it reads the same `contextEvolution`/`contextAt` answers an operator gets,
// so it can never answer over a different join from the one context-trace
// measures.
//
// Five readings it keeps apart, because collapsing any of them misleads:
//
//   - CONFIGURED vs DELIVERED. A contract item, a composed source and a
//     discovered file are configuration. Delivered means the bytes are in a
//     call's context, by the host's own record.
//   - WHOLE vs PARTIAL. Extent is decided by CONTENT and never by the command.
//     A read is whole only when a known version's whole text appears in what
//     came back. `cat` inside a compound command is whole when it is, and a
//     `tail -30` is partial however the command is spelled. The command's
//     shape is reported beside the verdict, never instead of it.
//   - WHICH VERSION. The bytes that came back are matched against every
//     version this machine can name: the launch receipt's retained copy, the
//     file's recent commits and the working tree now. When none matches, the
//     reading says so rather than reporting the current file.
//   - RETAINED. Per-call observations, losses bounded by the last positive
//     and first complete negative observation, and later reacquisitions.
//     A compaction is reported only when it falls inside that interval.
//   - OBEYED. Never answered. Every figure here is about what was supplied,
//     and the field says so on every source so a reader cannot infer it.
//
// And one rule above all of them: an absence is claimed only over a record
// that was read whole and holds no unreadable part. A truncated or missing
// record, an unreadable part, or a result whose request left the context
// makes the verdict `unknown`, with the reason, never `not_in_record`.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import type { AcquiredInput } from './context-acquired.js';
import { contextActions, contextCallReader, type ContextAt, type ContextAction, type QueryPart } from './context-query.js';
import type { TraceSource } from './context-trace.js';
import { readRetained, type StartupReceipt } from './startup-context.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const rec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** How many of a file's recent commits are offered as candidate versions.
 *  Enough to cover a working day on an active file. A read of an older version
 *  reports `unmatched`, which is true and says where to look. */
export const VERSION_DEPTH = 30;

/** One version of a source this machine can name. */
export interface KnownVersion {
  sha256: string;
  bytes: number;
  /** Where the bytes came from: `receipt`, `repo@<commit>` or `working tree`. */
  label: string;
  /** When that version was current, where the origin says: a commit's date. */
  at: string | null;
}

/** The question: a source, and what configuration said about it. */
export interface ReachQuestion {
  path: string;
  /** Why it is being asked about: the launch contract's kind, the receipt's
   *  role, or `asked` for a source the operator named. */
  configured: string[];
}

/** `whole_body` is a whole file less its leading YAML frontmatter, which the
 *  claude host strips from an instruction file it loads (measured on the GP
 *  `CLAUDE.md`, 2026-11-05). It is never reported as `whole`: the frontmatter
 *  did not reach the session. */
export type Extent = 'whole' | 'whole_body' | 'partial' | 'none' | 'failed' | 'write' | 'unknown';

/** One delivery of a source into the session: at launch, or acquired later. */
export interface Delivery {
  /** `startup` for bytes in the first call's instructions or messages, else the
   *  acquisition's own kind. */
  route: 'startup' | 'file' | 'command' | 'other';
  call_id: string | null;
  tool: string | null;
  /** The first call whose context held it. */
  entered: number | null;
  /** The request as it named the source, whole: a path, or the full command. */
  request: string | null;
  /** The request's own shape, for the reader to weigh beside `extent`: `read
   *  lines 41-80`, `cat in a 5-part compound command`, `tail (piped)`. */
  shape: string;
  extent: Extent;
  /** The version the returned bytes match, or null when none does. */
  version: KnownVersion | null;
  /** How `extent` and `version` were established, in a reader's terms. */
  evidence: string;
  /** Whether this delivery was still in the session's last call. `null` when
   *  the last call cannot be read. */
  retained_to_end: boolean | null;
  /** What happened to it, when it left. */
  left: string | null;
  residence?: { call: number; present: boolean | null; evidence: string }[];
  /** A loss is bounded by calls, not attributed to an arbitrary later
   * compaction. Unknown intermediate calls widen the interval. */
  losses?: { after_call: number; by_call: number; compactions: number[]; evidence: string }[];
}

export interface Availability {
  call: number;
  at: string | null;
  state: 'whole' | 'whole_body' | 'partial' | 'not_observed' | 'unknown';
  version: KnownVersion | null;
  evidence: string[];
}

export type ReachVerdict = 'reached_whole' | 'reached_body' | 'reached_partial' | 'mentioned_only' | 'not_in_record' | 'unknown';

export interface SourceReach {
  path: string;
  configured: string[];
  versions: KnownVersion[];
  /** Why the version list may be incomplete, where it may. */
  versions_note: string | null;
  /** From the launch receipt, where there is one: the launcher's own record of
   *  what it handed over and whether the host confirmed the bytes. */
  launch: { claim: string; role: string; sha256: string | null; host_confirmed: boolean | null } | null;
  deliveries: Delivery[];
  availability?: Availability[];
  /** A transcript summary is recorded evidence, not proof it was in a call.
   * A mention or excerpt is never promoted to full source text. */
  summaries?: { call: number; at: string | null; extent: Extent; mentions_path: boolean; evidence: string }[];
  verdict: ReachVerdict;
  detail: string;
  before_action?: { verdict: 'reached_before' | 'not_observed_before' | 'unknown'; detail: string; deliveries: number[]; availability: Availability | null };
  obeyed: 'not_determinable';
}

export interface ContextReach {
  session_id: string | null;
  harness: 'claude' | 'codex' | null;
  calls: number | null;
  source: TraceSource | null;
  /** Why the record cannot support an absence, where it cannot. `null` means
   *  the record was read whole with every part readable. */
  completeness: string | null;
  sources: SourceReach[];
  actions?: ContextAction[];
  action?: ContextAction | null;
  gaps: string[];
}

const OBEYED_GAP = 'whether the session acted on any source: every reading here is what was supplied, and no record on this machine observes what the model used';
const PROVIDER_GAP = 'anything the provider adds, rewrites, caches or drops inside its own service: no record on this machine observes it';
const SUBAGENT_GAP = 'what a subagent the session started read in its own context: only what came back to this context is counted';

// --- versions ---------------------------------------------------------------

/** Every version of `path` this machine can name, de-duplicated by content.
 *  `receiptText` is the launch's own retained copy, the strongest identity
 *  there is because it is what that launch was handed. */
export function knownVersions(path: string, receiptText: string | null): { versions: KnownVersion[]; note: string | null } {
  const { texts, note } = versionTexts(path, receiptText);
  return { versions: texts.map((t) => t.v), note };
}

/** The same, with each version's text for matching. Kept out of
 *  `KnownVersion`, which is printed and must not carry file content. */
function versionTexts(path: string, receiptText: string | null): { texts: { v: KnownVersion; text: string }[]; note: string | null } {
  const out: { v: KnownVersion; text: string }[] = [];
  const add = (text: string, label: string, at: string | null) => {
    const h = sha256(text);
    if (!out.some((x) => x.v.sha256 === h)) out.push({ v: { sha256: h, bytes: Buffer.byteLength(text, 'utf8'), label, at }, text });
  };
  if (receiptText !== null) add(receiptText, 'receipt', null);
  let note: string | null = null;
  const dir = dirname(path);
  try {
    const top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    // Relative to the repository as git spells it: a path through a symlinked
    // home would otherwise name a file git does not know.
    const rel = relative(realpathSync(top), existsSync(path) ? realpathSync(path) : path);
    const log = execFileSync('git', ['-C', top, 'log', `-n${VERSION_DEPTH}`, '--format=%H %cI', '--', rel], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of log.split('\n').filter(Boolean)) {
      const [commit, at] = line.split(' ');
      try {
        const text = execFileSync('git', ['-C', top, 'show', `${commit}:${rel}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
        add(text, `${top.split('/').pop()}@${commit!.slice(0, 8)}`, at ?? null);
      } catch {
        // A commit that deleted the file has no blob at that path.
      }
    }
  } catch {
    note = 'not in a git repository this reader could query, so no committed versions are known';
  }
  if (existsSync(path)) {
    try { add(readFileSync(path, 'utf8'), 'working tree', null); } catch { /* reported below by absence */ }
  }
  if (out.length === 0) note = note ?? 'no version of this file is readable on this machine now';
  else note = note ?? `uncommitted bytes that have since changed, and versions older than the last ${VERSION_DEPTH} commits, are not known`;
  return { texts: out, note };
}

// --- content evidence --------------------------------------------------------

/** A Read tool's line-numbered rendering, back to the file's bytes. Only when
 *  EVERY line carries the prefix: a command's own output that happens to start
 *  with a number is left alone. */
function unnumbered(text: string): string {
  const lines = text.split('\n');
  const numbered = /^\s*\d+\t/;
  const body = lines.filter((l) => l !== '');
  if (body.length === 0 || !body.every((l) => numbered.test(l) || l.startsWith('<system-reminder>') || l.startsWith('</system-reminder>'))) return text;
  return lines.filter((l) => numbered.test(l)).map((l) => l.replace(numbered, '')).join('\n');
}

const significant = (text: string): string[] => text.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length >= 8);

/** What `returned` holds of the versions: whole, a share of lines, or none. */
export function matchContent(returned: string, versions: { v: KnownVersion; text: string }[]): { extent: 'whole' | 'whole_body' | 'partial' | 'none'; version: KnownVersion | null; evidence: string } {
  const candidates = [returned, unnumbered(returned)];
  for (const { v, text } of versions) {
    const all = text.replace(/\n+$/, '');
    if (all.length > 0 && candidates.some((c) => c.includes(all))) {
      return { extent: 'whole', version: v, evidence: `the whole ${v.bytes}-byte text of ${v.label} (sha256 ${v.sha256.slice(0, 12)}) is in what came back` };
    }
  }
  for (const { v, text } of versions) {
    const fm = /^---\n[\s\S]*?\n---\n+/.exec(text);
    const body = fm ? text.slice(fm[0].length).replace(/\n+$/, '') : '';
    if (body.length > 0 && candidates.some((c) => c.includes(body))) {
      return { extent: 'whole_body', version: v, evidence: `all of ${v.label} (sha256 ${v.sha256.slice(0, 12)}) after its ${fm![0].trimEnd().split('\n').length}-line YAML frontmatter is in what came back; the frontmatter is not` };
    }
  }
  let best: { v: KnownVersion; found: number; of: number } | null = null;
  const back = new Set(significant(unnumbered(returned)).concat(significant(returned)).map((l) => l.trim()));
  for (const { v, text } of versions) {
    const lines = significant(text);
    const found = lines.filter((l) => back.has(l.trim())).length;
    if (found > 0 && (best === null || found / lines.length > best.found / best.of)) best = { v, found, of: lines.length };
  }
  if (best !== null) {
    return {
      extent: 'partial',
      version: best.v,
      evidence: `${best.found} of ${best.v.label}'s ${best.of} substantive lines are in what came back, and its whole text is not${versions.length > 1 ? ' (the version with the largest share is named; a partial read cannot fix the version exactly)' : ' (a partial read cannot fix the version exactly)'}`,
    };
  }
  return { extent: 'none', version: null, evidence: 'none of any known version\'s substantive lines is in what came back' };
}

/** The text a tool result carried, from the part's own payload. */
function resultText(payload: unknown[] | null, callId: string | null): string | null {
  if (payload === null || callId === null) return null;
  const texts: string[] = [];
  const collect = (v: unknown, depth = 0): void => {
    if (depth > 8) return;
    if (typeof v === 'string') {
      texts.push(v);
      if (/^\s*[\[{]/.test(v)) {
        try { collect(JSON.parse(v), depth + 1); } catch { /* clipped or plain text */ }
      }
    }
    else if (Array.isArray(v)) v.forEach((x) => collect(x, depth + 1));
    else if (rec(v)) {
      if (typeof v['text'] === 'string') collect(v['text'], depth + 1);
      else for (const k of ['content', 'output']) if (k in v) collect(v[k], depth + 1);
    }
  };
  for (const b of payload) {
    if (!rec(b)) continue;
    if (b['tool_use_id'] === callId || b['call_id'] === callId) collect(b['content'] ?? b['output']);
  }
  return texts.length === 0 ? null : texts.join('\n');
}

// --- request matching --------------------------------------------------------

/** Every path a shell command names, resolved the way the shell would have:
 *  against each `cd` in the command and against the session's directory. */
function commandPaths(command: string, cwd: string | null): { token: string; resolved: string[]; segment: number }[] {
  const segments = command.split(/&&|\|\||;|\n/);
  const cds = [...command.matchAll(/(?:^|[;&|\n]\s*)cd\s+("[^"]+"|'[^']+'|\S+)/g)].map((m) => m[1]!.replace(/^["']|["']$/g, ''));
  const out: { token: string; resolved: string[]; segment: number }[] = [];
  segments.forEach((seg, i) => {
    for (const raw of seg.split(/[\s|<>()]+/)) {
      const token = raw.replace(/^["']|["']$/g, '').replace(/^~(?=\/)/, process.env['HOME'] ?? '~');
      if (!/[A-Za-z0-9]\.[A-Za-z0-9]+$|\//.test(token)) continue;
      const resolved = isAbsolute(token) ? [normalize(token)] : [...cds.filter(isAbsolute), ...(cwd ? [cwd] : [])].map((d) => normalize(join(d, token)));
      out.push({ token, resolved, segment: i });
    }
  });
  return out;
}

/** The command's shape around the source, in a reader's words. */
function commandShape(command: string, segment: number): string {
  const segments = command.split(/&&|\|\||;|\n/).map((s) => s.trim()).filter(Boolean);
  const seg = command.split(/&&|\|\||;|\n/)[segment]?.trim() ?? '';
  const token = seg.split(/\s+/)[0] ?? '';
  const verb = /^(cat|head|tail|sed|rg|grep|less|more)$/.test(token) ? token : 'shell command';
  const piped = seg.includes('|');
  const parts = segments.length;
  return `${verb}${piped ? ' (piped)' : ''}${parts > 1 ? ` in a ${parts}-part compound command` : ''}`;
}

function samePath(a: string, b: string): boolean {
  if (normalize(a) === normalize(b)) return true;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

// --- the reading -------------------------------------------------------------

interface Acquisition { input: AcquiredInput; part: QueryPart; entered: number }

/** Whether each named source reached the session in `recordPath`, how much of
 *  it, which version, and whether it was still there at the end.
 *
 *  `recordPath` null means no host record could be found for the launch:
 *  every source then reads `unknown` with that reason, and the receipt half
 *  is still reported. */
export function contextReach(
  recordPath: string | null,
  questions: ReachQuestion[],
  opts: { receipt?: StartupReceipt | null; cwd?: string | null; recordMissing?: string; before?: string } = {},
): ContextReach | { error: string } {
  const receipt = opts.receipt ?? null;
  const cwd = opts.cwd ?? receipt?.cwd ?? null;
  const gaps = [OBEYED_GAP, PROVIDER_GAP, SUBAGENT_GAP];

  const launchFor = (path: string): SourceReach['launch'] => {
    const s = receipt?.sources.find((x) => samePath(x.path, path));
    if (!s) return null;
    return { claim: s.claim, role: s.role, sha256: s.content.sha256, host_confirmed: s.claim === 'supplied' ? receipt?.settled?.supplied_confirmed ?? null : null };
  };
  const receiptText = (path: string): string | null => {
    const s = receipt?.sources.find((x) => samePath(x.path, path));
    if (!s || !receipt) return null;
    const r = readRetained(s.content, receipt.recorded_at);
    return r.ok ? r.text : null;
  };

  const versionsOf = new Map<string, { versions: KnownVersion[]; note: string | null; texts: { v: KnownVersion; text: string }[] }>();
  for (const q of questions) {
    const { texts, note } = versionTexts(q.path, receiptText(q.path));
    versionsOf.set(q.path, { versions: texts.map((t) => t.v), note, texts });
  }

  const unknownAll = (why: string, source: TraceSource | null): ContextReach => ({
    session_id: null, harness: null, calls: null, source, completeness: why,
    sources: questions.map((q) => ({
      path: q.path, configured: q.configured, versions: versionsOf.get(q.path)!.versions, versions_note: versionsOf.get(q.path)!.note,
      launch: launchFor(q.path), deliveries: [], verdict: 'unknown', detail: why, obeyed: 'not_determinable',
    })),
    gaps,
  });

  if (recordPath === null) return unknownAll(opts.recordMissing ?? 'no host record for this session was found, so nothing can be said about what reached it after launch', null);

  const reader = contextCallReader(recordPath, { verbatim: true });
  if ('error' in reader) return unknownAll(`the host record could not be read: ${reader.error}`, reader.source);
  const evo = reader.evolution();
  const actionRead = contextActions(recordPath, true);
  const actions = 'error' in actionRead ? [] : actionRead.actions;
  const action = opts.before === undefined ? null : actions.find((a) => a.id === opts.before);
  if (opts.before !== undefined && action === undefined) return { error: `no recorded action with id ${opts.before}; use --actions to list action ids` };
  const last = reader.calls - 1;
  const first = last >= 0 ? reader.at(0) : null;
  const end = last >= 0 ? reader.at(last) : null;
  const firstOk = first !== null && !('error' in first) ? first : null;
  const endOk = end !== null && !('error' in end) ? end : null;

  // What makes an absence unsafe to claim, collected once for the session.
  const unsafe: string[] = [];
  if (evo.source.truncated) unsafe.push(`the record was read only to ${evo.source.read_bytes} of its ${evo.source.bytes} bytes`);
  if (evo.source.unparseable > 0) unsafe.push(`${evo.source.unparseable} line(s) of the record did not parse`);
  const allParts = evo.changes.flatMap((c) => c.added);
  const unreadable = allParts.filter((p) => p.origin === 'unreadable').length;
  if (unreadable > 0) unsafe.push(`${unreadable} part(s) of the session's context are unreadable on this machine`);
  const orphaned = allParts.flatMap((p) => p.acquired ?? []).filter((a) => a.basis === 'request_absent').length;
  if (orphaned > 0) unsafe.push(`${orphaned} tool result(s) have no readable request, so what they fetched is unknown`);
  if (endOk === null) unsafe.push('the last call\'s context could not be read');
  const missingInput = new Set<string>();
  for (let i = 0; i < reader.calls; i++) {
    const call = reader.at(i);
    if ('error' in call) missingInput.add(call.error);
    else for (const gap of call.unobserved) missingInput.add(gap);
  }
  unsafe.push(...missingInput);
  if (actions.some((a) => a.basis === 'opaque_wrapper')) unsafe.push('exec code has no observed nested execution metadata; mentioned commands are not executions');
  const outputIds = new Set(allParts.flatMap((p) => p.acquired ?? []).map((a) => a.call_id));
  if (actions.some((a) => a.basis === 'host_event' && (a.parent_call_id === null || !outputIds.has(a.parent_call_id)))) unsafe.push('nested execution has no unambiguously joined model-context result');
  const commands = [...allParts.flatMap((p) => p.acquired ?? []).filter((a) => a.kind === 'command').map((a) => a.source),
    ...actions.filter((a) => a.basis === 'host_event' && rec(a.request) && 'command' in a.request).map((a) => rec(a.request) ? str(a.request['command']) : null)];
  if (commands.some((command) => command === null || /[$`]/.test(command))) unsafe.push('a command has dynamic or unreadable arguments, so unresolved source paths cannot support absence');
  const completeness = unsafe.length === 0 ? null : unsafe.join('; ');

  const compactions = evo.changes.filter((c) => c.compaction !== null).map((c) => c.ordinal);

  const acquisitions: Acquisition[] = [];
  const seen = new Set<string>();
  for (const c of evo.changes) {
    for (const p of c.added) {
      for (const a of p.acquired ?? []) {
        const key = a.call_id ?? `${c.ordinal}:${p.slot}`;
        if (seen.has(key)) continue;
        seen.add(key);
        acquisitions.push({ input: a, part: p, entered: c.ordinal });
        // Execution events are not context. Search only the outer result.
        for (const event of actions.filter((x) => x.basis === 'host_event' && x.parent_call_id === a.call_id)) {
          if (!rec(event.request)) continue;
          const command = str(event.request['command']);
          const file = str(event.request['file_path']);
          const source = command ?? file;
          if (source === null) continue;
          acquisitions.push({ input: { ...a, tool: event.tool, kind: command !== null ? 'command' : 'file',
            source, source_field: command !== null ? 'command' : 'file_path', request: { ...event.request, workdir: event.cwd } }, part: p, entered: c.ordinal });
        }
      }
    }
  }

  const sources: SourceReach[] = questions.map((q) => {
    const known = versionsOf.get(q.path)!;
    const deliveries: Delivery[] = [];
    const availability: Availability[] = [];
    const matchesByText = new Map<string, ReturnType<typeof matchContent>>();
    const match = (text: string) => {
      let m = matchesByText.get(text);
      if (!m) { m = matchContent(text, known.texts); matchesByText.set(text, m); }
      return m;
    };
    const places = (call: ContextAt) => [
      ...(call.instructions?.blocks ?? []).map((b, i) => ({ where: `instruction block ${i} (${b.sha256})`, text: b.text ?? '' })),
      ...call.parts.flatMap((p) => [
        { where: `message ${p.slot} (${p.origin}; ${p.via.join(', ')}${p.caveat ? `; ${p.caveat}` : ''})`, text: p.text ?? '' },
        ...(p.acquired ?? []).map((a) => ({ where: `message ${p.slot}, result ${a.call_id} (${p.origin}; ${p.via.join(', ')}${p.caveat ? `; ${p.caveat}` : ''})`, text: resultText(p.payload, a.call_id) ?? '' })),
      ]),
    ];
    const recordIncomplete = evo.source.truncated || evo.source.unparseable > 0;
    const observe = (call: ContextAt): Availability => {
      const matches = places(call).map((p) => ({ ...p, m: match(p.text) })).filter((p) => p.m.extent !== 'none');
      const rank = { whole: 3, whole_body: 2, partial: 1, none: 0 };
      matches.sort((a, b) => rank[b.m.extent] - rank[a.m.extent]);
      const best = matches[0];
      const gaps = [...call.unobserved, ...(recordIncomplete ? ['the record is truncated or has unparseable lines'] : []), ...(known.texts.length === 0 ? ['no known source version is readable'] : [])];
      return { call: call.ordinal, at: call.at,
        state: best ? best.m.extent as Availability['state'] : gaps.length > 0 ? 'unknown' : 'not_observed',
        version: best?.m.version ?? null,
        evidence: [...matches.map((p) => `${p.where}: ${p.m.evidence}`), ...gaps],
      };
    };
    const summaries = evo.changes.filter((c) => c.compaction !== null).map((c) => {
      const text = c.compaction!.replacement_text;
      const match = text === null ? null : matchContent(text, known.texts);
      return { call: c.ordinal, at: c.compaction!.at, extent: match?.extent ?? 'unknown' as Extent,
        mentions_path: text !== null && (text.includes(q.path) || text.includes(q.path.split('/').at(-1)!)),
        evidence: text === null ? 'no separate boundary-summary text is readable here; replacement items, where recorded, are inspected in call availability'
          : `the boundary's recorded summary only (not a call input): ${match!.evidence}` };
    });

    // At launch: the version's bytes in the first call's instructions or its
    // messages. The host decides what a discovered file becomes, so the bytes
    // are looked for, never assumed from the receipt.
    if (firstOk !== null) {
      // Each instruction block and each message on its own first, so the
      // answer names WHERE; then all of them together, for a source the host
      // split across blocks.
      const places = [
        ...(firstOk.instructions?.blocks ?? []).map((b, i) => ({ where: `instruction block ${i}`, text: b.text ?? '' })),
        ...firstOk.parts.map((p) => ({ where: `message ${p.slot} (${p.role}, ${p.origin})`, text: p.text ?? '' })),
      ];
      const rank = { whole: 3, whole_body: 2, partial: 1, none: 0 } as const;
      let found: { where: string; m: ReturnType<typeof matchContent> } | null = null;
      for (const pl of places) {
        const m = matchContent(pl.text, known.texts);
        if (m.extent !== 'none' && (found === null || rank[m.extent] > rank[found.m.extent])) found = { where: pl.where, m };
      }
      if (found === null || found.m.extent === 'partial') {
        const m = matchContent(places.map((p) => p.text).join('\n'), known.texts);
        if (m.extent !== 'none' && (found === null || rank[m.extent] > rank[found.m.extent])) found = { where: 'the first call\'s instructions and messages together', m };
      }
      if (found !== null) {
        const { m } = found;
        deliveries.push({
          route: 'startup', call_id: null, tool: null, entered: 0, request: null,
          shape: `at launch, in ${found.where}`,
          extent: m.extent, version: m.version, evidence: m.evidence,
          retained_to_end: null, left: null,
        });
      }
    }

    for (const { input, part, entered } of acquisitions) {
      const args = rec(input.request) ? input.request : {};
      let shape: string | null = null;
      let route: Delivery['route'] = 'other';
      if (input.kind === 'file' && input.source !== null && samePath(input.source, q.path)) {
        route = 'file';
        if ('content' in args || 'old_string' in args || 'new_string' in args) shape = 'content' in args ? 'a whole-file write' : 'an edit';
        else if (args['offset'] !== undefined || args['limit'] !== undefined) {
          const from = Number(args['offset'] ?? 1);
          shape = `read lines ${from}${args['limit'] !== undefined ? `-${from + Number(args['limit']) - 1}` : ' onward'}`;
        } else shape = 'read with no range';
      } else if (input.kind === 'command' && input.source !== null) {
        const hit = commandPaths(input.source, str(args['workdir']) ?? str(args['cwd']) ?? cwd).find((t) => t.resolved.some((r) => samePath(r, q.path)));
        if (hit) { route = 'command'; shape = commandShape(input.source, hit.segment); }
      }
      if (shape === null) continue;
      const base = { route, call_id: input.call_id, tool: input.tool, entered, request: input.source, shape, retained_to_end: null, left: null };
      if (shape === 'a whole-file write' || shape === 'an edit') {
        deliveries.push({ ...base, extent: input.is_error === true ? 'failed' : 'write', version: null, evidence: input.is_error === true ? 'the host marked the result an error: nothing was written' : 'the session wrote to it; a write delivers no content of the file', retained_to_end: null, left: null });
        continue;
      }
      if (input.is_error === true) {
        deliveries.push({ ...base, extent: 'failed', version: null, evidence: 'the host marked the result an error, so no content of the file came back' });
        continue;
      }
      const text = resultText(part.payload, input.call_id);
      if (text === null) {
        deliveries.push({ ...base, extent: 'unknown', version: null, evidence: 'the result\'s content is not readable here, so its extent is unknown' });
        continue;
      }
      const m = matchContent(text, known.texts);
      deliveries.push({ ...base, extent: m.extent, version: m.version, evidence: m.evidence });
    }

    // Inspect every call, including calls BEFORE a compaction. A final hit
    // cannot erase an earlier loss, and a final miss cannot date it.
    for (let i = 0; i < reader.calls; i++) {
      const call = reader.at(i);
      if ('error' in call) {
        availability.push({ call: i, at: null, state: 'unknown', version: null, evidence: [call.error] });
        continue;
      }
      availability.push(observe(call));
      for (const d of deliveries) {
        if (d.entered === null || d.entered > i || !['whole', 'whole_body', 'partial'].includes(d.extent)) continue;
        // Startup is tracked by its exact matched bytes; a tool delivery by
        // both call id AND returned bytes, so a rewritten result is not retained.
        const original = acquisitions.find((a) => a.input.call_id === d.call_id);
        const originalText = original ? resultText(original.part.payload, d.call_id) : null;
        const vtext = known.texts.find((v) => v.v === d.version)?.text ?? null;
        const needle = vtext === null ? null : (d.extent === 'whole_body' ? vtext.replace(/^---\n[\s\S]*?\n---\n+/, '') : vtext).replace(/\n+$/, '');
        const present = d.route === 'startup'
          ? needle !== null && d.extent !== 'partial' && places(call).some((p) => matchContent(p.text, [{ v: d.version!, text: needle }]).extent === 'whole')
          : call.parts.some((p) => (p.acquired ?? []).some((a) => a.call_id === d.call_id) && originalText !== null && resultText(p.payload, d.call_id) === originalText);
        const unknown = recordIncomplete || call.unobserved.length > 0 || (d.route === 'startup' && (needle === null || d.extent === 'partial'));
        (d.residence ??= []).push({ call: i, present: present ? true : unknown ? null : false,
          evidence: present ? (d.route === 'startup' ? 'matched startup bytes are in this call' : 'this call holds the same tool result id and returned content')
            : unknown ? `retention cannot be determined: ${[...call.unobserved, ...(recordIncomplete ? ['record incomplete'] : []), ...(d.route === 'startup' && d.extent === 'partial' ? ['startup extent is partial'] : [])].join('; ')}`
            : 'this complete call does not hold the delivering content' });
      }
    }
    for (const d of deliveries) {
      let lastPresent: number | null = null;
      let missing = false;
      d.losses = [];
      for (const o of d.residence ?? []) {
        if (o.present === true) { lastPresent = o.call; missing = false; }
        else if (o.present === false && lastPresent !== null && !missing) {
          d.losses.push({ after_call: lastPresent, by_call: o.call,
            compactions: compactions.filter((k) => k > lastPresent! && k <= o.call),
            evidence: `present at call ${lastPresent}; not observed at call ${o.call}; intermediate unknown calls do not establish a loss boundary` });
          missing = true;
        }
      }
      d.retained_to_end = d.residence?.at(-1)?.present ?? null;
      const loss = d.losses[0];
      d.left = loss ? `no longer observed between calls ${loss.after_call} and ${loss.by_call}${loss.compactions.length > 0 ? `; compaction recorded at call ${loss.compactions.join(', ')} in that interval` : '; no compaction recorded in that interval'}` : null;
    }

    const read = deliveries.filter((d) => d.extent === 'whole' || d.extent === 'whole_body' || d.extent === 'partial');
    let verdict: ReachVerdict;
    let detail: string;
    if (read.some((d) => d.extent === 'whole')) {
      const d = read.find((x) => x.extent === 'whole')!;
      verdict = 'reached_whole';
      detail = `whole, ${d.version?.label ?? 'version unmatched'}, ${d.route === 'startup' ? d.shape : `at call ${d.entered} by ${d.shape}`}`;
    } else if (read.some((d) => d.extent === 'whole_body')) {
      const d = read.find((x) => x.extent === 'whole_body')!;
      verdict = 'reached_body';
      detail = `every line after its frontmatter, ${d.version?.label ?? 'version unmatched'}, ${d.route === 'startup' ? d.shape : `at call ${d.entered} by ${d.shape}`}; the frontmatter itself did not reach the session`;
    } else if (read.length > 0) {
      verdict = 'reached_partial';
      detail = `only in part: ${read.map((d) => `${d.shape} at call ${d.entered}`).join('; ')}`;
    } else if (known.texts.length === 0) {
      verdict = 'unknown'; detail = 'no known version is readable here, so returned content cannot establish source extent or revision';
    } else if (deliveries.some((d) => d.extent === 'unknown')) {
      verdict = 'unknown'; detail = 'a request named it, but its returned content is unreadable';
    } else if (deliveries.length > 0) {
      verdict = 'mentioned_only';
      detail = `named by ${deliveries.length} request(s), none returning its content: ${deliveries.map((d) => `${d.shape} (${d.extent})`).join('; ')}`;

    } else if (completeness !== null || availability.some((o) => o.state === 'unknown')) {
      verdict = 'unknown';
      detail = `not found in what is readable, and the record cannot support an absence: ${completeness ?? 'some call inputs are incomplete; see availability evidence'}`;
    } else {
      verdict = 'not_in_record';
      detail = `no request named it and no known version's bytes are in the first call's context; the record was read whole with every part readable (${known.versions.length} version(s) looked for)`;
    }
    if (read.length > 0 && read.every((d) => d.version === null)) detail += '; the bytes match no version known here';
    let before_action: SourceReach['before_action'];
    if (opts.before !== undefined) {
      const atAction = action?.issued_call == null ? null : availability.find((o) => o.call === action.issued_call) ?? null;
      const prior = read.flatMap((d) => d.entered !== null && action?.issued_call != null && d.entered <= action.issued_call ? [deliveries.indexOf(d)] : []);
      const sameBatch = deliveries.some((d) => (action?.parent_call_id != null && d.call_id === action.parent_call_id)
        || (action?.basis === 'direct_request' && action.issued_call != null && d.route !== 'startup' && d.entered === action.issued_call + 1));
      before_action = prior.length > 0
        ? { verdict: 'reached_before', detail: 'these deliveries entered model context no later than the call that issued the action; arrival is historical; availability reports the issuing call separately and proves no obedience', deliveries: prior, availability: atAction }
        : { verdict: sameBatch || completeness !== null || action?.issued_call == null || action?.basis === 'opaque_wrapper' ? 'unknown' : 'not_observed_before',
          detail: sameBatch ? 'source output and action belong to the same tool batch; completion order does not establish delivery to the model before the nested action'
            : action?.issued_call == null ? 'the action has no known issuing model call'
            : completeness !== null ? `no earlier delivery proved; ${completeness}` : 'no source delivery observed in the context that issued the action', deliveries: [], availability: atAction };
    }
    return { path: q.path, configured: q.configured, versions: known.versions, versions_note: known.note, launch: launchFor(q.path), deliveries, availability, summaries, verdict, detail, ...(before_action ? { before_action } : {}), obeyed: 'not_determinable' };
  });

  return {
    session_id: endOk?.session_id ?? firstOk?.session_id ?? evo.session_id,
    harness: evo.harness,
    calls: reader.calls,
    source: evo.source,
    completeness,
    actions: actions.map((a) => ({ ...a, request: null })),
    action: action ? { ...action, request: null } : null,
    sources,
    gaps: [...gaps, ...(evo.harness === 'codex' ? ['codex records turns and items, not each call\'s message array: a call\'s context is this reader\'s arithmetic, as context-query says'] : [])],
  };
}

/** The sources a launch's own records name: its contract items and every
 *  source its receipt recorded, each with what configuration said of it. */
export function launchQuestions(receipt: StartupReceipt | null): ReachQuestion[] {
  if (receipt === null) return [];
  const out = new Map<string, string[]>();
  const note = (path: string, why: string) => out.set(path, [...(out.get(path) ?? []), why]);
  for (const s of receipt.sources) note(s.path, s.claim === s.role ? s.claim : `${s.claim} ${s.role}`);
  for (const i of receipt.required_context?.items ?? []) if (i.path !== null) note(i.path, `contract ${i.kind}`);
  return [...out.entries()].map(([path, configured]) => ({ path, configured }));
}

// --- rendering ---------------------------------------------------------------

export function renderContextReach(r: ContextReach): string {
  const out: string[] = [];
  out.push(`context reach — ${r.harness ?? 'no'} session ${r.session_id?.slice(0, 8) ?? '?'}…, ${r.calls ?? '?'} calls`);
  if (r.source) out.push(`record: ${r.source.path} (${r.source.read_bytes.toLocaleString('en-US')}B read of ${r.source.bytes.toLocaleString('en-US')}B)`);
  out.push(r.completeness === null ? 'record: read whole, every part readable, so an absence below is an absence from the record' : `record: an absence cannot be claimed — ${r.completeness}`);
  for (const s of r.sources) {
    out.push('');
    out.push(`${s.verdict.padEnd(15)} ${s.path}`);
    out.push(`  configured: ${s.configured.join(', ') || '—'}${s.launch ? `; launch receipt: ${s.launch.claim === s.launch.role ? s.launch.claim : `${s.launch.claim} ${s.launch.role}`}${s.launch.host_confirmed === null ? '' : s.launch.host_confirmed ? ', host confirmed the bytes' : ', host did NOT confirm the bytes'}` : ''}`);
    out.push(`  ${s.detail}`);
    if (s.before_action) out.push(`  before ${r.action?.tool ?? '?'} (${r.action?.id ?? '?'}): ${s.before_action.verdict} — ${s.before_action.detail}`);
    if (s.before_action?.availability) out.push(`    issuing call ${s.before_action.availability.call}: ${s.before_action.availability.state}`);
    for (const [i, o] of (s.availability ?? []).entries()) {
      const previous = s.availability?.[i - 1];
      if (previous?.state === o.state && previous.version?.sha256 === o.version?.sha256) continue;
      out.push(`  availability at call ${o.call}: ${o.state}${o.version ? ` (${o.version.label})` : ''}`);
      for (const e of o.evidence) out.push(`    ${e}`);
    }
    for (const summary of s.summaries ?? []) out.push(`  summary recorded at boundary call ${summary.call}: ${summary.extent}${summary.mentions_path ? ', mentions source path' : ''}; ${summary.evidence}`);
    for (const d of s.deliveries) {
      out.push(`  - call ${d.entered ?? '?'}: ${d.shape} -> ${d.extent}${d.version ? ` (${d.version.label}, sha256 ${d.version.sha256.slice(0, 12)})` : ''}${d.retained_to_end === true ? ', observed in context at the end' : d.retained_to_end === false ? ', not observed in the last call' : ', final retention unknown'}${d.left ? `; ${d.left}` : ''}`);
      out.push(`      ${d.evidence}`);
    }
    out.push(`  versions known: ${s.versions.map((v) => v.label).join(', ') || 'none'}${s.versions_note ? ` (${s.versions_note})` : ''}`);
    out.push('  obeyed: not determinable from any record here');
  }
  out.push('');
  out.push('this answer cannot say:');
  for (const g of r.gaps) out.push(`  - ${g}`);
  // The same last act as context-query's renderers: a source path or command
  // is session-controlled text.
  return out.join('\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
