// What one session's context actually was, per model invocation, read from the
// host CLI's own record.
//
// context-coverage.ts asks whether this installation's CONFIGURED account is
// still true, and startup-context.ts records what one launch was handed at the
// moment it was handed over. Neither can say what reached the model on the
// fortieth call of a session: what had been added since launch, what the host
// had dropped, and how big any of it was. That is the gap R-55 is for, and the
// audit behind context-coverage (crew:projects/r50/CONTEXT-COVERAGE.md, H-2952)
// recorded it as "No record" on every path. That was too pessimistic. Both host
// CLIs retain a per-invocation ledger, and both record compaction; this module
// reads them, and reports the parts they do NOT hold as its own findings rather
// than as silence (H-3724).
//
// Five distinctions this file is built around, because collapsing any of them
// claims more than the records hold:
//   - INVOCATION vs SESSION. A session is many model calls with different
//     inputs. Every figure here is per invocation, and a session-level total is
//     never presented as the context any one call received.
//   - PRESENT vs RECOVERABLE vs RECONSTRUCTED. A message an invocation
//     references is present in that call's context. It is recoverable if its
//     content is retained somewhere we can read, and reconstructed if only the
//     record's own transcript can supply it. Claude's record references far
//     more messages than it retains blobs for; the transcript joins to the
//     rest through each assistant entry's `requestRef`, and that join is
//     reported as an inference with its own measured accuracy (`recovery`),
//     never folded into the retained fraction.
//   - ADDED vs REMOVED vs COMPACTED. A shorter message list is a removal; a
//     removal the host accompanies with a replacement summary is a compaction.
//     Reporting the first as the second would invent a summary, and reporting
//     the second as the first would lose the one record of what replaced the
//     dropped turns.
//   - STRUCTURE vs CONTENT. This module retains no content. It records
//     identity, byte sizes, and the host's own hashes, and leaves the content
//     in the host record and in this installation's own blob store. That keeps
//     a trace free of credentials by construction rather than by redaction, and
//     a hash is the immutable reference the brief asks for.
//   - OBSERVED vs PARTIAL vs UNAVAILABLE. Each required category carries its
//     own state and the reason for it. A category nothing could be said about
//     is named; absent would read as covered.
//
// No collector is added. Everything read here is a file the host CLI already
// wrote, and the trace is derived at read time so a host upgrade that changes
// what it retains shows up as a category going partial rather than as a stored
// figure that quietly stopped being true.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { claudeHome, readClaudeHostRecord } from './context-coverage.js';
import type { LaunchJournalEntry } from './launch-journal.js';
import type { ProviderConfig } from './types.js';
import { readBounded } from './team.js';

/** The most of a host record this reads. The largest rollout on the machine
 *  this was built against was 29.7MB, and unlike context-coverage's bounded
 *  read there is no early stop: a compaction can be the last entry in the
 *  file, so a trace that stopped at the first few entries would report
 *  `evolution` as absent on exactly the sessions that had one. A record over
 *  the ceiling is read as far as the ceiling and says so. */
export const TRACE_BYTE_CEILING = 33_554_432;

export type TraceState = 'observed' | 'partial' | 'unavailable';

/** The categories H-3724 requires a trace to account for. They are a fixed
 *  list because a reading that silently dropped one would read as complete. */
export const TRACE_CATEGORIES = [
  'identity',
  'invocations',
  'instructions',
  'tools',
  'additions',
  'evolution',
  'sizes',
] as const;
export type TraceCategory = (typeof TRACE_CATEGORIES)[number];

export interface TraceSource {
  path: string;
  /** The file's real size, not the amount read. */
  bytes: number;
  read_bytes: number;
  truncated: boolean;
  lines: number;
  /** Lines that did not parse. A host writing a partial last line while the
   *  session runs is the ordinary cause, so this is reported, not fatal. */
  unparseable: number;
}

export interface TraceBlock {
  bytes: number;
  sha256: string;
}

/** One system-prompt-and-tools configuration. Claude re-emits a shape whenever
 *  it changes and names it by hash, so a session's shapes are its instruction
 *  and tool-schema timeline. */
export interface TraceShape {
  ref: string;
  at: string | null;
  system_blocks: TraceBlock[];
  system_bytes: number;
  tools: string[];
  tools_bytes: number;
  /** The first invocation that used it, by ordinal. */
  first_invocation: number;
}

export interface TraceInvocation {
  ordinal: number;
  at: string | null;
  model: string | null;
  shape_ref: string | null;
  /** How many messages this call's context held. `null` where the host records
   *  turns but not the message array it sent (codex). */
  messages: number | null;
  added: number | null;
  removed: number | null;
  /** How many of this call's messages have retained content somewhere
   *  readable. Never assumed equal to `messages`. */
  recoverable: number | null;
  /** How many more the record's own transcript reconstructs, by the explicit
   *  join below. Kept apart from `recoverable` because it is an inference. */
  resolved: number | null;
  /** The transcript entries that reconstruct this call's otherwise unreadable
   *  tail, by uuid and in sent order, so an operator can go and read them.
   *  Identity, not content: this module retains none. */
  resolved_via: string[];
  /** The host's own digest of the request, where it writes one. */
  digest: string | null;
  /** Server-side context management the host asked for on this call. */
  managed: string[];
}

/** What the record's own transcript says about the messages the host retained
 *  no blob for.
 *
 *  Claude's transcript entries are not merely adjacent to the requests: every
 *  assistant entry carries `requestRef`, the api-request id whose reply it is,
 *  so the join is an EXPLICIT key and not a position. That is the correction
 *  this field exists for — the first reading of this record called the
 *  remainder joinable "only by position" and declined to make the join.
 *
 *  It is still an inference, because the transcript holds what the host wrote
 *  down and the request holds what it sent, and those differ. So every figure
 *  here is measured on the record's own validation set: the slots where a blob
 *  exists AND the transcript reconstructs one, where the two can be compared
 *  byte for byte. A reader gets the accuracy, not an assurance.
 */
export interface TraceRecovery {
  /** Referenced messages with no retained blob that the transcript resolves. */
  resolved: number;
  /** ...and the ones it does not, which stay unreadable. */
  unresolved: number;
  /** Reply groups where the transcript's message count disagreed with the
   *  request's own. The join's structural failure mode: reported, because a
   *  silent fall-back to position is the thing this field replaces. */
  group_mismatches: number;
  /** Slots where both a blob and a reconstruction exist. */
  checked: number;
  /** ...and how many matched byte for byte. */
  exact: number;
  by_role: Record<string, { checked: number; exact: number }>;
  /** Why an inexact reconstruction was inexact, counted by failure mode. */
  modes: Record<string, number>;
}

export interface TraceCompaction {
  at: string | null;
  trigger: string | null;
  pre_tokens: number | null;
  post_tokens: number | null;
  dropped_tokens: number | null;
  /** What the host LISTS as preserved at the boundary, by its own count: on
   *  claude a list of transcript entries, on codex its `retained_context`.
   *  NOT the message array of the next call — the two disagree, and it is the
   *  next request that says what was sent. */
  preserved_messages: number | null;
  /** An immutable reference to what replaced the dropped turns, where the host
   *  writes one: a response id, or the summary's own hash. */
  replacement: string | null;
  /** How the token figures were arrived at. Unknown overhead is not zero. */
  basis: string;
}

export interface TraceCoverage {
  category: TraceCategory;
  state: TraceState;
  reason: string;
}

export interface ContextTrace {
  harness: 'claude' | 'codex';
  source: TraceSource;
  identity: {
    session_id: string | null;
    cli_version: string | null;
    cwd: string | null;
    models: string[];
    provider: string | null;
    /** The repository revision the session started against, where the host
     *  records it. context-coverage reports this `unsupported` from the launch
     *  journal alone; the codex rollout has it for free. */
    source_revision: string | null;
    /** Where this file picks up in its thread, when the host wrote it as a
     *  CONTINUATION of one: the codex `session_meta.history_base`, whose
     *  ordinal the file's own first entry carries. The entries before it are
     *  in a different record of the same thread, so the categories below are
     *  about a TAIL of the thread and not about all of it. `null` where the
     *  host writes no such field, which is every claude transcript and every
     *  codex rollout that opened its own thread.
     *
     *  `record` is the earlier segment itself, resolved by the cut the base
     *  states (`readCodexBaseSegment`), so a --json consumer has a path to
     *  follow and not only a thread id; `resolution` says how it was found, or
     *  why it was not. */
    history_base: { thread_id: string | null; entries_before: number; byte_offset: number | null; record: string | null; resolution: string } | null;
  };
  shapes: TraceShape[];
  invocations: TraceInvocation[];
  /** Content the host retained for this session's messages, measured. */
  retained: {
    referenced: number | null;
    recoverable: number | null;
    by_role: Record<string, number>;
  };
  /** What the transcript recovers of the rest, and how accurately. `null` on a
   *  harness that needs no recovery because every item carries its content. */
  recovery: TraceRecovery | null;
  compactions: TraceCompaction[];
  coverage: TraceCoverage[];
  /** What this trace cannot reach at all, named so a reader does not take the
   *  categories above for the whole context. */
  unobservable: string[];
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const state = (category: TraceCategory, s: TraceState, reason: string): TraceCoverage => ({ category, state: s, reason });

/** Provider-internal material is the ceiling on every claim here, and it is
 *  the same on both harnesses: what a provider adds, caches or drops inside its
 *  own service is not in any file on this machine. Stated once, carried by
 *  every trace, so no reading of one implies otherwise. */
const PROVIDER_CEILING =
  'anything the provider adds, rewrites, caches or drops inside its own service: no record on this machine observes it';

export interface ParsedRecord {
  entries: Record<string, unknown>[];
  source: TraceSource;
  error?: string;
}

/** One host record, parsed. Exported for context-query.ts, which answers an
 *  operator's three questions over the same entries this trace reads. */
export function parseTraceRecord(path: string): ParsedRecord {
  const read = readBounded(path, TRACE_BYTE_CEILING);
  if (!read.ok) {
    return { entries: [], source: { path, bytes: read.bytes, read_bytes: 0, truncated: false, lines: 0, unparseable: 0 }, error: read.error };
  }
  const lines = read.text.split('\n');
  // A truncated read's last line is a fragment, not an entry. So is the empty
  // tail of a complete read.
  if (read.truncated) lines.pop();
  const entries: Record<string, unknown>[] = [];
  let unparseable = 0;
  let counted = 0;
  for (const line of lines) {
    if (!line) continue;
    counted++;
    try {
      const parsed: unknown = JSON.parse(line);
      if (record(parsed)) entries.push(parsed);
      else unparseable++;
    } catch {
      unparseable++;
    }
  }
  return {
    entries,
    source: {
      path,
      bytes: read.bytes,
      read_bytes: Buffer.byteLength(read.text, 'utf8'),
      truncated: read.truncated,
      lines: counted,
      unparseable,
    },
  };
}

/** Which host wrote this record, decided by what is in it rather than by where
 *  it sits: the two stores have moved before, and a path is a weaker witness
 *  than an entry. */
export function harnessOf(entries: Record<string, unknown>[]): 'claude' | 'codex' | null {
  for (const e of entries) {
    const type = str(e['type']);
    if (type === 'session_meta' || type === 'turn_context' || type === 'response_item') return 'codex';
    if (type === 'api-request' || type === 'api-request-shape' || type === 'api-request-blob') return 'claude';
    if (type === 'assistant' || type === 'user') {
      // Both stores hold message entries; claude's carry a sessionId and a
      // version, codex nests everything under `payload`.
      if (typeof e['sessionId'] === 'string') return 'claude';
    }
  }
  return null;
}

/** One message the host retained a blob for, WITH its content.
 *
 *  The trace above reports identity, sizes and hashes only. The query surface
 *  in context-query.ts reads the same blobs with their parts, because an
 *  operator following a part of one invocation's context to its origin has to
 *  see what the part was. Neither reading stores anything: both are derived
 *  from the host's own record at read time. */
export interface ClaudeBlob {
  role: string;
  bytes: number;
  types: string[];
  hashes: string[];
  parts: unknown[];
}

/** A slot the host kept no blob for, as the transcript reconstructs it. Kept
 *  apart from a blob everywhere, because it is an inference whose accuracy is
 *  measured in `recovery` rather than assumed. */
export interface ClaudeReconstruction {
  role: string;
  types: string[];
  hashes: string[];
  /** The transcript entries it was assembled from, by uuid, in sent order. */
  via: string[];
  parts: unknown[];
  /** Exact normalized role/content identity, calibrated on this record's blobs.
   *  This omits cache_control and says nothing about transport dispatch. */
  verified_hash?: string;
}

/** The instructions and tool schemas of one request shape, as text.
 *
 *  `definition` is the tool entry the host wrote, whole. A name, a size and a
 *  description are what an operator reads; they are NOT the tool, and an audit
 *  that asks what the model was told a tool takes is asking for the input
 *  schema — which the record retains and a summary of three fields throws away
 *  (R-56, H-3818). */
export interface ClaudeShapeText {
  system: string[];
  tools: { name: string; bytes: number; description: string | null; definition: unknown }[];
}

/** One reading of a claude record, indexed once.
 *
 *  `claudeTrace` turns this into a per-category state with no content in it;
 *  `context-query.ts` reads the same index with content. ONE index, so a query
 *  can never answer over a different join than the one `recovery` measured —
 *  which is the whole value of the second increment's correction, and would be
 *  lost the moment the read surface grew a second implementation of it. */
export interface ClaudeIndex {
  sessionId: string | null;
  cliVersion: string | null;
  cwd: string | null;
  models: string[];
  shapes: Map<string, TraceShape>;
  shapeTexts: Map<string, ClaudeShapeText>;
  blobs: Map<string, ClaudeBlob>;
  /** Every api-request entry, in file order. */
  requests: Record<string, unknown>[];
  byId: Map<string, Record<string, unknown>>;
  compactions: TraceCompaction[];
  summaryBytes: number | null;
  summaryText: string | null;
  /** Each boundary's own summary. Never reuse the final summary earlier. */
  summaries: Map<TraceCompaction, string>;
  /** The exact message list of one call, or null where the chain hits a base
   *  this record does not hold. */
  listFor: (r: Record<string, unknown>) => string[] | null;
  /** By slot hash, for the slots no blob exists for. */
  reconstructedFor: Map<string, ClaudeReconstruction>;
  recovery: TraceRecovery;
}

export function indexClaude(entries: Record<string, unknown>[]): ClaudeIndex {
  const shapes = new Map<string, TraceShape>();
  // Per blob: its role, its size, and the hash of each content block. The
  // blocks are what the join below is checked against, and a hash per block
  // says WHERE a reconstruction came apart while still retaining no content.
  const blobs = new Map<string, ClaudeBlob>();
  const requests: Record<string, unknown>[] = [];
  const transcript: Record<string, unknown>[] = [];
  const hashTranscript: Record<string, unknown>[] = [];
  let hashCalibration = true;
  let calibratedBlobs = 0;
  // The native host hashes logical role/content with sorted keys and without
  // cache_control. Never assume that convention on an uncalibrated record.
  const normalize = (value: unknown): unknown => Array.isArray(value) ? value.map(normalize)
    : record(value) ? Object.fromEntries(Object.keys(value).sort()
      .filter((key) => key !== 'cache_control').map((key) => [key, normalize(value[key])])) : value;
  const identity = (value: unknown): string => sha256(JSON.stringify(normalize(value)));
  const compactions: TraceCompaction[] = [];
  let sessionId: string | null = null;
  let cliVersion: string | null = null;
  let cwd: string | null = null;
  const models = new Set<string>();
  let summaryBytes: number | null = null;
  let summaryText: string | null = null;
  const summaries = new Map<TraceCompaction, string>();
  const shapeTexts = new Map<string, ClaudeShapeText>();

  for (const e of entries) {
    const type = str(e['type']);
    if ((type === 'user' || type === 'assistant') && record(e['message']) && e['isSidechain'] !== true) {
      // Includes compact summaries, which the previous-request reply-group join
      // deliberately does not treat as ordinary user replies.
      hashTranscript.push(e);
    }
    if (sessionId === null) sessionId = str(e['sessionId']);
    if (cliVersion === null) cliVersion = str(e['version']);
    if (cwd === null) cwd = str(e['cwd']);
    if (type === 'api-request-shape') {
      const ref = str(e['shapeHash']);
      const shape = e['shape'];
      if (!ref || shapes.has(ref) || !record(shape)) continue;
      const system = Array.isArray(shape['system']) ? shape['system'] : [];
      const tools = Array.isArray(shape['tools']) ? shape['tools'] : [];
      const blocks: TraceBlock[] = [];
      const texts: string[] = [];
      for (const block of system) {
        const text = record(block) ? str(block['text']) : null;
        if (text === null) continue;
        blocks.push({ bytes: bytes(text), sha256: sha256(text) });
        texts.push(text);
      }
      shapeTexts.set(ref, {
        system: texts,
        tools: tools.map((t) => ({
          name: record(t) ? str(t['name']) ?? '(unnamed)' : '(unnamed)',
          bytes: bytes(JSON.stringify(t)),
          description: record(t) ? str(t['description']) : null,
          definition: t,
        })),
      });
      shapes.set(ref, {
        ref,
        at: str(e['timestamp']),
        system_blocks: blocks,
        system_bytes: blocks.reduce((t, b) => t + b.bytes, 0),
        tools: tools.map((t) => (record(t) ? str(t['name']) ?? '(unnamed)' : '(unnamed)')),
        tools_bytes: bytes(JSON.stringify(tools)),
        first_invocation: -1,
      });
    } else if (type === 'api-request-blob') {
      const hash = str(e['hash']);
      const message = e['message'];
      if (!hash || !record(message)) continue;
      calibratedBlobs++;
      if (identity(message) !== hash) hashCalibration = false;
      const content = message['content'];
      const parts: unknown[] = Array.isArray(content) ? content : [content];
      blobs.set(hash, {
        role: str(message['role']) ?? '(unroled)',
        bytes: bytes(JSON.stringify(message)),
        types: parts.map((b) => (record(b) ? str(b['type']) ?? '(untyped)' : 'text')),
        hashes: parts.map((b) => sha256(JSON.stringify(b))),
        parts,
      });
    } else if (type === 'api-request') {
      requests.push(e);
      const params = e['params'];
      const model = record(params) ? str(params['model']) : null;
      if (model) models.add(model);
    } else if (str(e['subtype']) === 'compact_boundary') {
      const meta = e['compactMetadata'];
      const pre = record(meta) ? num(meta['preTokens']) : null;
      const post = record(meta) ? num(meta['postTokens']) : null;
      const preserved = record(meta) && record(meta['preservedMessages']) && Array.isArray((meta['preservedMessages'] as Record<string, unknown>)['uuids'])
        ? ((meta['preservedMessages'] as Record<string, unknown>)['uuids'] as unknown[]).length
        : null;
      const anchor = record(meta) && record(meta['preservedSegment']) ? str((meta['preservedSegment'] as Record<string, unknown>)['anchorUuid']) : null;
      compactions.push({
        at: str(e['timestamp']),
        trigger: record(meta) ? str(meta['trigger']) : null,
        pre_tokens: pre,
        post_tokens: post,
        dropped_tokens: record(meta) ? num(meta['cumulativeDroppedTokens']) : null,
        preserved_messages: preserved,
        replacement: anchor,
        basis: "the host's own token counts at the boundary, in its units; the summary that replaced the dropped turns is the next entry in this record",
      });
    } else if (e['isCompactSummary'] === true) {
      const message = e['message'];
      const content = record(message) ? message['content'] : null;
      if (typeof content === 'string') {
        summaryBytes = bytes(content); summaryText = content;
        const boundary = compactions.at(-1);
        if (boundary && !summaries.has(boundary)) summaries.set(boundary, content);
      }
    } else if ((type === 'user' || type === 'assistant') && record(e['message']) && e['isSidechain'] !== true) {
      // The host's own narrative of the session, and the place the content of
      // the messages it kept no blob for actually is. A sidechain entry is a
      // subagent's own conversation and not part of this request stream, so
      // including it would put another session's turns in this one's tail.
      transcript.push(e);
    }
  }

  // Each request names its base and how many of that base's messages it kept,
  // so the message list of every call is reconstructable without the host ever
  // writing one out. A base this record does not hold leaves the chain open
  // rather than being guessed at.
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of requests) {
    const id = str(r['id']);
    if (id) byId.set(id, r);
  }
  const listOf = new Map<string, string[] | null>();
  const listFor = (r: Record<string, unknown>, depth = 0): string[] | null => {
    const id = str(r['id']) ?? '';
    const cached = listOf.get(id);
    if (cached !== undefined) return cached;
    if (depth > requests.length) return null;
    const baseId = str(r['base']);
    let prefix: string[] | null = [];
    if (baseId !== null) {
      const base = byId.get(baseId);
      prefix = base ? listFor(base, depth + 1) : null;
    }
    const tail = Array.isArray(r['tail']) ? r['tail'].filter((h): h is string => typeof h === 'string') : [];
    const keep = num(r['keep']);
    const list = prefix === null || keep === null ? null : prefix.slice(0, keep).concat(tail);
    listOf.set(id, list);
    return list;
  };

  // Which call first ran under each shape. A property of the record, so it is
  // settled here: when it was set in the trace's own later loop instead, every
  // other reader of this index saw -1 — the sentinel, read as "unknown".
  for (const [i, r] of requests.entries()) {
    const ref = str(r['shapeHash']);
    const shape = ref === null ? undefined : shapes.get(ref);
    if (shape && shape.first_invocation === -1) shape.first_invocation = i;
  }

  // The join to the remainder.
  //
  // Every assistant transcript entry carries `requestRef`, the api-request id
  // whose reply it is, so what a request ADDED is the PREVIOUS request's reply
  // group: its assistant message, assembled from that group's blocks in sent
  // order, then the user message the host built from the tool results that
  // followed. The host retains a blob for what it synthesizes and leaves these
  // to the transcript, which is why the retained fraction is the half it does.
  //
  // What keeps this a reading rather than a guess is that the host retains a
  // blob for SOME of these slots as well. Those are a validation set the
  // record carries itself: each reconstruction is compared against the blob
  // block by block, and the ways the two come apart are counted. The measured
  // answer on fourteen loop sessions was that an assistant message
  // reconstructs byte for byte and a user message does so two times in three,
  // because the host appends and wraps text of its own on the way out.
  const groups = new Map<string, { assistant: Record<string, unknown>[]; user: Record<string, unknown>[] }>();
  let openGroup: string | null = null;
  for (const e of transcript) {
    const ref = str(e['requestRef']);
    if (str(e['type']) === 'assistant' && ref !== null) {
      openGroup = ref;
      let group = groups.get(ref);
      if (!group) { group = { assistant: [], user: [] }; groups.set(ref, group); }
      group.assistant.push(e);
    } else if (str(e['type']) === 'user' && openGroup !== null) {
      groups.get(openGroup)!.user.push(e);
    }
  }

  // The transcript keeps a tool call as the model wrote it. The host rewrites
  // some inputs before they go on the wire and records that form beside it, so
  // reconstructing from the model's form would report a command the next
  // call's context never held.
  const blocksOf = (e: Record<string, unknown>): unknown[] => {
    const message = e['message'] as Record<string, unknown>;
    const content = message['content'];
    const raw: unknown[] = Array.isArray(content) ? content : [{ type: 'text', text: typeof content === 'string' ? content : '' }];
    const wire = record(e['wireToolInputs']) ? (e['wireToolInputs'] as Record<string, unknown>) : null;
    if (wire === null) return raw;
    return raw.map((b) => {
      if (!record(b) || b['type'] !== 'tool_use') return b;
      const id = str(b['id']);
      return id !== null && id in wire ? { ...b, input: wire[id] } : b;
    });
  };
  const reconstruct = (group: { assistant: Record<string, unknown>[]; user: Record<string, unknown>[] }) => {
    const ordered = [...group.assistant].sort((a, b) => (num(a['apiBlockIndex']) ?? 0) - (num(b['apiBlockIndex']) ?? 0));
    const message = (role: string, from: Record<string, unknown>[]) => {
      const parts = from.flatMap(blocksOf);
      return {
        role,
        types: parts.map((b) => (record(b) ? str(b['type']) ?? '(untyped)' : 'text')),
        hashes: parts.map((b) => sha256(JSON.stringify(b))),
        via: from.map((e) => str(e['uuid']) ?? '(unuuided)'),
        parts,
      };
    };
    const user = message('user', group.user);
    return user.types.length > 0 ? [message('assistant', ordered), user] : [message('assistant', ordered)];
  };

  // Recover older preserved turns and compact summaries by identity rather
  // than by the previous request. Only keep candidates named by this stream;
  // never search other records, and never upgrade a merely plausible match.
  const hashRecovered = new Map<string, ClaudeReconstruction>();
  if (hashCalibration && calibratedBlobs > 0) {
    const wanted = new Set(requests.flatMap((r) => Array.isArray(r['tail'])
      ? r['tail'].filter((h): h is string => typeof h === 'string' && !blobs.has(h)) : []));
    let role: string | null = null, assistantId: string | null = null;
    let parts: unknown[] = [], via: string[] = [];
    for (const e of hashTranscript) {
      if (hashRecovered.size === wanted.size) break;
      const message = e['message'] as Record<string, unknown>;
      const nextRole = str(message['role']);
      if ((nextRole !== 'user' && nextRole !== 'assistant') || message['content'] === undefined) {
        role = null; parts = []; via = []; continue;
      }
      const id = str(message['id']);
      if (role !== nextRole || (nextRole === 'assistant' && (id === null || id !== assistantId))) {
        parts = []; via = [];
      }
      role = nextRole; assistantId = id;
      parts = parts.concat(blocksOf(e));
      via = via.concat(str(e['uuid']) ?? '(unuuided)');
      const hash = identity({ role, content: parts });
      if (!wanted.has(hash) || hashRecovered.has(hash)) continue;
      hashRecovered.set(hash, {
        role, parts, via, verified_hash: hash,
        types: parts.map((b) => record(b) ? str(b['type']) ?? '(untyped)' : 'text'),
        hashes: parts.map((b) => sha256(JSON.stringify(b))),
      });
    }
  }

  const recovery: TraceRecovery = { resolved: 0, unresolved: 0, group_mismatches: 0, checked: 0, exact: 0, by_role: {}, modes: {} };
  const reconstructedFor = new Map<string, ClaudeReconstruction>(hashRecovered);
  const mode = (why: string) => { recovery.modes[why] = (recovery.modes[why] ?? 0) + 1; };
  for (const [n, r] of requests.entries()) {
    const tail = Array.isArray(r['tail']) ? r['tail'].filter((h): h is string => typeof h === 'string') : [];
    recovery.resolved += tail.filter((h) => hashRecovered.has(h)).length;
    const missing = tail.filter((h) => !blobs.has(h) && !hashRecovered.has(h));
    const previous = n === 0 ? null : str(requests[n - 1]!['id']);
    const group = previous === null ? undefined : groups.get(previous);
    if (group === undefined) {
      recovery.unresolved += missing.length;
      continue;
    }
    const reconstructed = reconstruct(group);
    // A retained `system` blob in a tail is one the host synthesized; the
    // transcript never holds it. The slots a reply group accounts for are the
    // others, in order.
    const slots = tail.filter((h) => blobs.get(h)?.role !== 'system');
    if (slots.length !== reconstructed.length) {
      // The structural failure, named rather than papered over by falling back
      // to position — which is what reading this remainder positionally would
      // have done on every group, right or wrong.
      recovery.group_mismatches++;
      recovery.unresolved += missing.length;
      continue;
    }
    for (const [k, hash] of slots.entries()) {
      const message = reconstructed[k]!;
      const blob = blobs.get(hash);
      if (blob === undefined) {
        if (hashRecovered.has(hash)) continue;
        recovery.resolved++;
        reconstructedFor.set(hash, message);
        continue;
      }
      recovery.checked++;
      const role = recovery.by_role[message.role] ?? { checked: 0, exact: 0 };
      role.checked++;
      if (blob.role === message.role && blob.hashes.join() === message.hashes.join()) {
        recovery.exact++;
        role.exact++;
      } else if (blob.role !== message.role) {
        mode('the retained message and the reconstruction disagree on the role');
      } else if (blob.hashes.length > message.hashes.length && blob.hashes.slice(0, message.hashes.length).join() === message.hashes.join()) {
        mode(`the host appended ${blob.types.slice(message.types.length).join('+')} the transcript does not carry`);
      } else if (blob.types.join() === message.types.join()) {
        mode('the host wrapped or rewrote a block before sending it');
      } else {
        mode('the retained message and the reconstruction disagree in shape');
      }
      recovery.by_role[message.role] = role;
    }
  }


  return {
    sessionId,
    cliVersion,
    cwd,
    models: [...models],
    shapes,
    shapeTexts,
    blobs,
    requests,
    byId,
    compactions,
    summaryBytes,
    summaryText,
    summaries,
    listFor,
    reconstructedFor,
    recovery,
  };
}

function claudeTrace(entries: Record<string, unknown>[], source: TraceSource): ContextTrace {
  const { sessionId, cliVersion, cwd, models, shapes, blobs, requests, byId, compactions, summaryBytes, listFor, reconstructedFor, recovery } = indexClaude(entries);

  const invocations: TraceInvocation[] = [];
  const referenced = new Set<string>();
  for (const [i, r] of requests.entries()) {
    const list = listFor(r);
    const baseId = str(r['base']);
    const baseList = baseId !== null ? byId.get(baseId) : undefined;
    const baseLength = baseList ? listFor(baseList)?.length ?? null : 0;
    const keep = num(r['keep']);
    const tail = Array.isArray(r['tail']) ? r['tail'].length : null;
    const params = r['params'];
    const management = record(params) && record(params['context_management']) ? (params['context_management'] as Record<string, unknown>)['edits'] : null;
    const shapeRef = str(r['shapeHash']);
    let recoverable: number | null = null;
    let resolved: number | null = null;
    if (list) {
      recoverable = 0;
      resolved = 0;
      for (const h of list) {
        referenced.add(h);
        if (blobs.has(h)) recoverable++;
        else if (reconstructedFor.has(h)) resolved++;
      }
    }
    const via = (Array.isArray(r['tail']) ? r['tail'] : [])
      .filter((h): h is string => typeof h === 'string')
      .flatMap((h) => reconstructedFor.get(h)?.via ?? []);
    invocations.push({
      ordinal: i,
      at: str(r['timestamp']),
      model: record(params) ? str(params['model']) : null,
      shape_ref: shapeRef,
      messages: list ? list.length : null,
      added: tail,
      removed: baseLength !== null && keep !== null ? Math.max(0, baseLength - keep) : null,
      recoverable,
      resolved,
      resolved_via: via,
      digest: str(r['requestDigest']),
      managed: Array.isArray(management)
        ? management.map((m) => (record(m) ? str(m['type']) ?? '(untyped)' : '(untyped)'))
        : [],
    });
  }

  const byRole: Record<string, number> = {};
  for (const b of blobs.values()) byRole[b.role] = (byRole[b.role] ?? 0) + 1;
  let recoverableTotal = 0;
  for (const h of referenced) if (blobs.has(h)) recoverableTotal++;

  const unroledShape = [...shapes.values()].some((s) => s.tools.includes('(unnamed)'));
  const coverage: TraceCoverage[] = [
    sessionId
      ? state('identity', 'observed', `session ${sessionId}, cli ${cliVersion ?? 'unrecorded'}, cwd from the record's own field`)
      : state('identity', 'partial', 'no entry in this record carries a session id'),
    requests.length === 0
      ? state('invocations', 'unavailable', 'no api-request entries: this host CLI predates the per-request ledger, or the session never reached a model call')
      : invocations.some((i) => i.messages === null)
        ? state('invocations', 'partial', `${invocations.filter((i) => i.messages === null).length} of ${invocations.length} calls name a base this record does not hold, so their message list stops at the gap`)
        : state('invocations', 'observed', `${invocations.length} calls, each with its exact message list, in order, reconstructed from base/keep/tail`),
    shapes.size === 0
      ? state('instructions', 'unavailable', 'no api-request-shape entry: the host instructions and repository rules this session was given are not in this record')
      : state('instructions', 'observed', `${shapes.size} distinct system-prompt configurations, each block hashed; a change mid-session is a new shape with its own first invocation`),
    shapes.size === 0
      ? state('tools', 'unavailable', 'tool definitions travel with the request shape, and no shape is retained')
      : state('tools', unroledShape ? 'partial' : 'observed', unroledShape
        ? 'a retained shape holds a tool entry without a name, so the inventory is incomplete for that configuration'
        : `tool schemas retained in full with every shape; ${[...shapes.values()][0]?.tools.length ?? 0} in the first`),
    referenced.size === 0
      ? state('additions', 'unavailable', 'no message list could be reconstructed, so nothing can be said about what was added')
      : state('additions', recoverableTotal === referenced.size ? 'observed' : 'partial', recoverableTotal === referenced.size
        ? `every one of ${referenced.size} referenced messages has retained content`
        : `${recoverableTotal} of ${referenced.size} referenced messages have retained content (${Math.round((100 * recoverableTotal) / referenced.size)}%): the host retains a blob for what it synthesizes — system reminders, recalled memory, injected instruction files — and leaves ordinary turns to this record's own transcript. The transcript resolves ${recovery.resolved} more through each assistant entry's own requestRef${recovery.unresolved === 0 ? '' : `, and ${recovery.unresolved} not at all`}, which is an inference and stays in \`recovery\` rather than being counted as retention${recovery.checked === 0 ? '' : `; measured against the ${recovery.checked} slots the host retained a blob for too, ${recovery.exact} reconstruct byte for byte`}. This stays PARTIAL on that account: a reconstruction is what the host wrote down, not what it sent`),
    compactions.length === 0
      ? state('evolution', invocations.some((i) => (i.removed ?? 0) > 0) ? 'partial' : 'observed', invocations.some((i) => (i.removed ?? 0) > 0)
        ? 'a call dropped messages its base held with no compaction boundary recorded, so what replaced them is unknown'
        : 'no messages were dropped in this session and no compaction occurred: the evolution is additions only, and that is a reading, not an absence of coverage')
      : state('evolution', 'observed', `${compactions.length} compaction(s) with the host's own before and after token counts, the preserved messages by id, and the replacement summary in this record${summaryBytes === null ? '' : ` (${summaryBytes} bytes)`}`),
    state('sizes', 'partial', 'byte sizes here are of the retained JSON, measured with Buffer.byteLength; token figures appear only where the host wrote them, in its own units, and the request overhead between the two is not observable from this record'),
  ];

  return {
    harness: 'claude',
    source,
    identity: { session_id: sessionId, cli_version: cliVersion, cwd, models: [...models], provider: null, source_revision: null, history_base: null },
    shapes: [...shapes.values()],
    invocations,
    retained: { referenced: referenced.size, recoverable: recoverableTotal, by_role: byRole },
    recovery,
    compactions,
    coverage,
    unobservable: [
      PROVIDER_CEILING,
      'what the host appended to or wrapped a reconstructed message with: the transcript holds the payload it wrote down, and `recovery` measures how often that differed from what went out',
      'whether the model attended to any of it: every figure here is about what was supplied',
    ],
  };
}

function codexTrace(entries: Record<string, unknown>[], source: TraceSource): ContextTrace {
  const invocations: TraceInvocation[] = [];
  const compactions: TraceCompaction[] = [];
  const models = new Set<string>();
  const shapes = new Map<string, TraceShape>();
  let sessionId: string | null = null;
  let cliVersion: string | null = null;
  let cwd: string | null = null;
  let provider: string | null = null;
  let revision: string | null = null;
  let baseInstructions: TraceBlock | null = null;
  let historyBase: { thread_id: string | null; entries_before: number; byte_offset: number | null; record: string | null; resolution: string } | null = null;
  let items = 0;
  let additionalTools = false;
  const usage = new Map<string, number>();
  const deltas: { at: string | null; keys: string[] }[] = [];
  const itemKinds: Record<string, number> = {};

  for (const e of entries) {
    const type = str(e['type']);
    const payload = record(e['payload']) ? (e['payload'] as Record<string, unknown>) : null;
    if (type === 'session_meta' && payload) {
      sessionId = str(payload['session_id']) ?? str(payload['id']);
      cliVersion = str(payload['cli_version']);
      cwd = str(payload['cwd']);
      provider = str(payload['model_provider']);
      const git = record(payload['git']) ? (payload['git'] as Record<string, unknown>) : null;
      revision = git ? str(git['commit_hash']) : null;
      const base = record(payload['history_base']) ? (payload['history_base'] as Record<string, unknown>) : null;
      const before = base ? num(base['end_ordinal_exclusive']) : null;
      // Zero is not a base: every rollout is written in `paginated` history
      // mode, and only a positive ordinal means entries exist that this file
      // does not have.
      if (base !== null && before !== null && before > 0) {
        const stated = { thread_id: str(base['thread_id']), entries_before: before, byte_offset: num(base['end_byte_offset']) };
        // Resolved here rather than named: requirement 6 wants a part
        // followable to its origin, and a thread id is not a path. The reader
        // in context-query.ts splices the earlier segment's own context from
        // the same cut; this trace reports only that it resolves and where to.
        const earlier = readCodexBaseSegment(source.path, stated);
        historyBase = 'why' in earlier
          ? { ...stated, record: null, resolution: `not resolved: ${earlier.why}` }
          : { ...stated, record: earlier.path, resolution: `resolved to ${earlier.path}: its first ${stated.byte_offset} bytes are exactly the ${before} entries this record picks up after${earlier.rejected.length === 0 ? '' : `, where ${earlier.rejected.length} other record(s) naming the thread were not that cut`}` };
      }
      const instructions = record(payload['base_instructions']) ? (payload['base_instructions'] as Record<string, unknown>) : null;
      const text = instructions ? str(instructions['text']) : str(payload['base_instructions']);
      if (text !== null) baseInstructions = { bytes: bytes(text), sha256: sha256(text) };
    } else if (type === 'world_state' && payload) {
      // The origins record: the host writes each source either as its text or
      // as its own hash, and both are the immutable reference a trace needs.
      const stateBlock = record(payload['state']) ? (payload['state'] as Record<string, unknown>) : null;
      if (!stateBlock) continue;
      // `full: false` is a DELTA carrying only the keys that moved. Reading one
      // as a configuration reports every absent key as an empty inventory —
      // the first run of this reader called a tool list of 35 a tool list of 0
      // on the strength of one such entry. A delta is a change point.
      if (payload['full'] !== true) {
        deltas.push({ at: str(e['timestamp']), keys: Object.keys(stateBlock) });
        continue;
      }
      const tools = record(stateBlock['tools']) ? Object.keys(stateBlock['tools'] as Record<string, unknown>) : [];
      const top = record(stateBlock['top_level_tools']) ? Object.keys(stateBlock['top_level_tools'] as Record<string, unknown>) : [];
      const agents = record(stateBlock['agents_md']) ? str((stateBlock['agents_md'] as Record<string, unknown>)['text']) : null;
      const skills = record(stateBlock['host_skills']) ? str((stateBlock['host_skills'] as Record<string, unknown>)['body']) : null;
      const blocks: TraceBlock[] = [];
      if (baseInstructions) blocks.push(baseInstructions);
      if (agents !== null) blocks.push({ bytes: bytes(agents), sha256: sha256(agents) });
      if (skills !== null) blocks.push({ bytes: bytes(skills), sha256: sha256(skills) });
      const ref = sha256(JSON.stringify([blocks.map((b) => b.sha256), tools, top]));
      if (!shapes.has(ref)) {
        shapes.set(ref, {
          ref,
          at: str(e['timestamp']),
          system_blocks: blocks,
          system_bytes: blocks.reduce((t, b) => t + b.bytes, 0),
          tools: [...tools, ...top],
          tools_bytes: bytes(JSON.stringify([stateBlock['tools'], stateBlock['top_level_tools']])),
          first_invocation: invocations.length,
        });
      }
    } else if (type === 'turn_context' && payload) {
      const model = str(payload['model']);
      if (model) models.add(model);
      const collaboration = record(payload['collaboration_mode']) ? (payload['collaboration_mode'] as Record<string, unknown>) : null;
      const settings = collaboration && record(collaboration['settings']) ? (collaboration['settings'] as Record<string, unknown>) : null;
      const developer = settings ? str(settings['developer_instructions']) : null;
      invocations.push({
        ordinal: invocations.length,
        at: str(e['timestamp']),
        model,
        shape_ref: [...shapes.keys()].at(-1) ?? null,
        // The rollout records a turn and every item in order; it does not
        // record the message array sent on each underlying API call, so a
        // per-call count would be our arithmetic rather than the host's.
        messages: null,
        added: null,
        removed: null,
        recoverable: null,
        // Every item carries its own content inline, so there is nothing to
        // recover and nothing to infer: `null` here is not a gap.
        resolved: null,
        resolved_via: [],
        digest: str(payload['turn_id']),
        managed: developer === null ? [] : [`developer_instructions ${bytes(developer)}B`],
      });
    } else if (type === 'compacted' && payload) {
      const retained = record(payload['retained_context']) ? (payload['retained_context'] as Record<string, unknown>) : null;
      const latest = record(payload['latest_token_usage_record']) ? (payload['latest_token_usage_record'] as Record<string, unknown>) : null;
      const turnUsage = latest && record(latest['turn_token_usage']) ? (latest['turn_token_usage'] as Record<string, unknown>) : null;
      const callUsage = latest && record(latest['usage']) ? (latest['usage'] as Record<string, unknown>) : null;
      const userMessages = retained && Array.isArray(retained['user_messages']) ? retained['user_messages'].length : null;
      const assistantMessages = retained && Array.isArray(retained['assistant_messages']) ? retained['assistant_messages'].length : null;
      const incomplete = retained
        ? retained['incomplete'] === true || retained['user_messages_incomplete'] === true || retained['assistant_messages_incomplete'] === true
        : false;
      compactions.push({
        at: str(e['timestamp']),
        trigger: str(payload['message']) || 'unrecorded',
        pre_tokens: turnUsage ? num(turnUsage['input_tokens']) : null,
        post_tokens: callUsage ? num(callUsage['input_tokens']) : null,
        dropped_tokens: null,
        preserved_messages: userMessages === null && assistantMessages === null ? null : (userMessages ?? 0) + (assistantMessages ?? 0),
        replacement: str(payload['compaction_response_id']),
        // BOTH figures are pre-compaction, which is the reading `pre → post`
        // invites and gets wrong: `pre_tokens` is the TURN's cumulative input
        // and `post_tokens` the call its usage record was written after, so
        // `404925 → 204655` read as the shrink while 24,837 — the host's figure
        // for the compacting call itself — sat on the next row of the timeline.
        // Said here because a --json reader has this string and not the row
        // (ward on H-3763).
        basis: `the host's own usage record at the boundary, and BOTH figures are pre-compaction: pre is the TURN's cumulative input tokens and post is the last call before the boundary, so their difference is not a drop and neither is the size of the new context. The host states no dropped figure, and the shrink is read from its per-call input figures either side of the boundary, which the timeline quotes${incomplete ? '. The host marks its retained set INCOMPLETE, so the preserved count is a floor' : ''}`,
      });
    } else if (type === 'response_item' && payload) {
      items++;
      const kind = str(payload['type']) ?? '(untyped)';
      itemKinds[kind] = (itemKinds[kind] ?? 0) + 1;
      if (kind === 'additional_tools') additionalTools = true;
    } else if (type === 'token_usage_record' && payload) {
      const u = record(payload['usage']) ? (payload['usage'] as Record<string, unknown>) : null;
      if (u) for (const [k, v] of Object.entries(u)) {
        const n = num(v);
        if (n !== null) usage.set(k, (usage.get(k) ?? 0) + n);
      }
    }
  }

  const coverage: TraceCoverage[] = [
    sessionId
      ? state('identity', 'observed', `session ${sessionId}, cli ${cliVersion ?? 'unrecorded'}, provider ${provider ?? 'unrecorded'}, and the cwd repository at ${revision ?? 'an unrecorded revision'}`)
      : state('identity', 'partial', 'no session_meta entry: this record was not opened by a host that writes one'),
    invocations.length === 0
      ? state('invocations', 'unavailable', 'no turn_context entries, so nothing says which model ran with what settings')
      : state('invocations', 'partial', `${invocations.length} turns with their model, settings and sandbox policy in order, and ${items} items in the history. The rollout does not record the message array sent on each underlying API call, so per-call message counts are not available and are not computed here`),
    baseInstructions === null
      ? state('instructions', 'unavailable', 'no base_instructions in session_meta: the host prompt this session was given is not in this record')
      : state('instructions', 'observed', `the host's own prompt verbatim (${baseInstructions.bytes}B), the repository AGENTS.md and the host skills body, each hashed; mode and permission instructions are present as the host's own hashes rather than text${deltas.length === 0 ? '' : `. ${deltas.length} partial world_state update(s) moved only ${[...new Set(deltas.flatMap((d) => d.keys))].join(', ')}, and are recorded as change points rather than read as configurations`}`),
    shapes.size === 0
      // A continuation segment can hold no FULL world_state at all — one of
      // the three here does not — and the inventory its calls ran under is
      // then the earlier segment's, which the read surface reports as the
      // configuration in force. Unavailable in this record either way; where
      // the hop resolved, saying only "not in this record" sends an operator
      // looking for something already readable.
      ? state('tools', 'unavailable', `no full world_state entry, so the tool inventory this session was given is not in this record${historyBase === null ? '' : historyBase.record === null ? `. It CONTINUES thread ${historyBase.thread_id ?? '(unnamed)'}, whose earlier segment would hold it, and that segment did not resolve here: ${historyBase.resolution}` : `. It CONTINUES thread ${historyBase.thread_id ?? '(unnamed)'}, and the last full state before the cut is in ${historyBase.record}, the earlier segment, which the read surface reports as the configuration in force for these calls`}`)
      : state('tools', 'partial', `${[...shapes.values()][0]?.tools.length ?? 0} tools named. Server descriptions are present as text; top-level tool schemas are present as the host's own hashes, so their sizes are not measurable from this record${additionalTools ? ', and an additional_tools item means the inventory changed mid-session' : ''}`),
    items === 0
      ? state('additions', 'unavailable', 'no response_item entries, so nothing says what was added during the session')
      : historyBase === null
        ? state('additions', 'observed', `${items} items in recorded order: messages, reasoning, tool calls and tool outputs, each with its content`)
        // `observed` over a TAIL. The items are each whole, and the sequence is
        // not: the thread's earlier entries are in another record (ward on
        // H-3763).
        : state('additions', 'partial', `${items} items in recorded order, each with its content — but this record CONTINUES thread ${historyBase.thread_id ?? '(unnamed)'} from ordinal ${historyBase.entries_before}, so it holds the thread's additions only from there, and the ${historyBase.entries_before} entries before it are in a different record of the same thread. ${historyBase.record === null ? `That record was not resolved here, so what this one holds is all there is to read: ${historyBase.resolution}` : `That record is ${historyBase.record}, and the read surface splices the context it held at the cut, so a call's parts there are whole; the ADDITIONS counted here are still this segment's own`}`),
    compactions.length === 0
      ? historyBase === null
        ? state('evolution', 'observed', 'no compaction in this session: the evolution is additions only, and that is a reading, not an absence of coverage')
        // The starkest reading of a continuation segment: an evolution stated
        // whole for a session whose context began in another file, with no
        // boundary anywhere in this one to rebase it.
        : state('evolution', 'partial', `no compaction in this record, and it continues thread ${historyBase.thread_id ?? '(unnamed)'} from ordinal ${historyBase.entries_before}: with no boundary to replace the context, EVERY call here was given the thread's earlier entries, which are in a different record. The evolution readable here is this segment's additions, not the session's${historyBase.record === null ? '' : `, and what those calls carried in is readable from ${historyBase.record}`}`)
      : state('evolution', 'partial', `${compactions.length} compaction(s) with the window chain, the replacement response id and the retained user and assistant messages. The host states no dropped-token figure, and marks its retained set's completeness itself, so a count here is a floor`),
    usage.size === 0
      ? state('sizes', 'partial', 'no token_usage_record entries; byte sizes here are of the retained JSON, measured with Buffer.byteLength')
      : state('sizes', 'observed', `the host's own per-response token counts, summed over the session as ${[...usage.entries()].map(([k, v]) => `${k} ${v}`).join(', ')}, in its units`),
  ];

  return {
    harness: 'codex',
    source,
    identity: { session_id: sessionId, cli_version: cliVersion, cwd, models: [...models], provider, source_revision: revision, history_base: historyBase },
    shapes: [...shapes.values()],
    invocations,
    // Every response item carries its own content inline, so an item counted
    // here is an item readable here. `by_role` is the item kind, which is what
    // the rollout distinguishes instead of a message role.
    retained: { referenced: items, recoverable: items, by_role: itemKinds },
    recovery: null,
    compactions,
    coverage,
    unobservable: [
      PROVIDER_CEILING,
      'the message array of each underlying API call: the rollout records turns and items, not requests',
      'whether the model attended to any of it: every figure here is about what was supplied',
    ],
  };
}

/** Control bytes rendered visibly, for any text read out of a host record and
 *  printed to a terminal.
 *
 *  A record holds whatever a session's tool results held — including pages an
 *  agent fetched — so an escape sequence in it is attacker-controlled text,
 *  and printing it raw lets that text rewrite what the operator's terminal
 *  DISPLAYS of a context: retitle the window, clear the screen, write the
 *  clipboard. Reported by ward's security review of the read surface (H-3750
 *  finding 1) and measured again on this module's own renderer before it
 *  shipped: 3 ESC and 2 BEL bytes reached stdout from a crafted opener.
 *
 *  Visible, not stripped: the bytes were in the context, so an answer that
 *  removed them would be a less true reading than one that shows them as
 *  what they are. JSON output needs none of this — the encoder escapes them —
 *  which is why this belongs in the renderers and not in the readers. */
export function visibleControls(text: string): string {
  // C0 minus tab and newline, DEL, and the C1 range. \u001b becomes the
  // six characters a reader can see.
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\u${c.codePointAt(0)!.toString(16).padStart(4, '0')}`);
}

/** Read one host record into a trace. The harness is decided by what the
 *  record contains; a path neither adapter recognises is refused by name
 *  rather than read as the other one. */
export function contextTrace(path: string): ContextTrace | { error: string; source: TraceSource } {
  const parsed = parseTraceRecord(path);
  if (parsed.error) return { error: parsed.error, source: parsed.source };
  const harness = harnessOf(parsed.entries);
  if (harness === null) {
    return {
      error: parsed.entries.length === 0
        ? 'This record holds no parseable entries, so no harness can be identified and no trace can be read.'
        : 'No entry in this record is one either adapter recognises, so the harness that wrote it is unknown and reading it as either would invent the shape.',
      source: parsed.source,
    };
  }
  return harness === 'claude' ? claudeTrace(parsed.entries, parsed.source) : codexTrace(parsed.entries, parsed.source);
}

/** The host record one settled launch's session is written in, or the reason
 *  there is none. The join key is the launch journal's own
 *  `provider_session_id`, and it is only ever there once a launch has SETTLED:
 *  a dispatching entry carries no id, so a live run has no trace and saying so
 *  is the honest answer rather than reading the previous run's file.
 *
 *  The id is validated by `readClaudeHostRecord` and `findCodexRecord` before
 *  either builds a path from it, because the string reaches us through a
 *  journal this process did not write (H-3599). */
/** The adapter a launch's session ran under. The journal's `provider` is the
 *  roster's provider NAME, which is the adapter only for the two Rev ships; a
 *  named provider (`[providers.codex-cfo-finance] runtime = "codex"`) is not.
 *  The journal records the runtime from H-2845 on; older entries resolve the
 *  name through the roster's providers table, and fall back to the name. */
export function launchRuntime(launch: LaunchJournalEntry, providers?: Record<string, ProviderConfig>): string | null {
  const session = launch.session;
  if (!session) return null;
  return session.runtime ?? providers?.[session.provider]?.runtime ?? session.provider;
}

export function recordForLaunch(launch: LaunchJournalEntry, cwd: string, providers?: Record<string, ProviderConfig>): { path: string } | { why: string } {
  const session = launch.session;
  if (!session) return { why: `Launch ${launch.launch_id} has not settled, so it carries no host session id to join to.` };
  if (session.provider_session_id_state !== 'observed' || !session.provider_session_id) {
    return { why: `Launch ${launch.launch_id} settled with no observed host session id (${session.provider_session_id_state}), so its host record cannot be located.` };
  }
  const id = session.provider_session_id;
  if (launchRuntime(launch, providers) === 'codex') {
    const path = findCodexRecord(id);
    return path ? { path } : { why: `No rollout under ${codexHome()}/sessions names session ${id}. The host store is the host's: it is not versioned with our releases and nothing stops it being pruned.` };
  }
  const found = readClaudeHostRecord(id, cwd);
  if (!found) return { why: `No transcript under ${claudeHome()}/projects names session ${id}. The host store is the host's: it is not versioned with our releases and nothing stops it being pruned.` };
  return { path: found.path };
}

/** The most of a host record this reads to answer the one-field question
 *  below. The codex rollout writes its `session_meta` as the FIRST entry, so
 *  the revision is in the first line; parsing up to TRACE_BYTE_CEILING of
 *  rollout to reach a field in its opening line would make an identity lookup
 *  cost a whole trace. */
export const META_BYTE_CEILING = 262_144;

/** The repository revision a launch's session started against, from the HOST's
 *  own record rather than from the launch journal — which has never carried
 *  one, and reports `unsupported` for that reason.
 *
 *  Only the codex rollout records it, free, in its session_meta. The claude
 *  transcript does not, so `null` here is two different things and the reason
 *  says which: a host that does not record it, and a record we could not read.
 */
export function sourceRevisionForLaunch(launch: LaunchJournalEntry, cwd: string, providers?: Record<string, ProviderConfig>): { revision: string | null; why: string } {
  const found = recordForLaunch(launch, cwd, providers);
  if ('why' in found) return { revision: null, why: found.why };
  if (launchRuntime(launch, providers) !== 'codex') {
    return { revision: null, why: 'The claude transcript records no repository revision of its own; what this installation knows about the tree is in the startup receipt, not in the host record.' };
  }
  const read = readBounded(found.path, META_BYTE_CEILING);
  if (!read.ok) return { revision: null, why: read.error };
  const first = read.text.split('\n', 1)[0] ?? '';
  let parsed: unknown;
  try { parsed = JSON.parse(first); } catch { return { revision: null, why: `The first entry of ${found.path} did not parse, so its session metadata could not be read.` }; }
  if (!record(parsed) || str(parsed['type']) !== 'session_meta') {
    return { revision: null, why: `The first entry of ${found.path} is not session_meta, so this rollout does not open the way the adapter expects.` };
  }
  const payload = parsed['payload'];
  const git = record(payload) && record(payload['git']) ? (payload['git'] as Record<string, unknown>) : null;
  const commit = git ? str(git['commit_hash']) : null;
  if (commit === null) return { revision: null, why: 'This rollout carries session_meta without a git commit, which is what a session started outside a repository looks like.' };
  return { revision: commit, why: `session_meta.git.commit_hash in ${found.path}` };
}

/** `~/.codex` unless the operator moved it, read from the host's own variable
 *  the way usage.ts reads it. */
export function codexHome(): string {
  const configured = process.env['CODEX_HOME'];
  return configured && configured.trim() ? configured : join(homedir(), '.codex');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every codex rollout whose filename carries this id, LATEST SEGMENT FIRST.
 *  The filename embeds a timestamp as well as the id and the directory is the
 *  session's own date, so the id alone cannot be turned into a path: the day
 *  directories are walked instead and the id is matched as a filename
 *  component.
 *
 *  An id can name more than one file. A thread the host RESUMED is written as
 *  several rollouts, and each segment carries the thread id as its own
 *  `session_meta.session_id` — parent and child are indistinguishable by that
 *  field — differing only by a trailing segment id in the name. Both segments
 *  of one thread here sit in the same day directory, so the previous ordering,
 *  the directory's own, named no winner between them. Day directories and
 *  filenames both begin with the host's own timestamp, so lexicographic
 *  descending is chronological. */
export function findCodexRecords(id: string): string[] {
  if (!UUID.test(id)) return [];
  const root = join(codexHome(), 'sessions');
  if (!existsSync(root)) return [];
  const hits: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[];
    try { names = readdirSync(dir, { withFileTypes: true }).map((d) => (d.isDirectory() ? `d:${d.name}` : `f:${d.name}`)); } catch { return; }
    if (depth === 3) {
      for (const name of names.filter((n) => n.startsWith('f:')).map((n) => n.slice(2)).sort().reverse()) {
        if (name.endsWith('.jsonl') && name.includes(id)) hits.push(join(dir, name));
      }
      return;
    }
    for (const name of names.filter((n) => n.startsWith('d:')).sort().reverse()) walk(join(dir, name.slice(2)), depth + 1);
  };
  walk(root, 0);
  return hits;
}

/** The record one session id names: the latest segment of its thread. Where a
 *  thread was resumed that is the segment the run went on in, and the earlier
 *  ones are reachable FROM it through its own `history_base`
 *  (`readCodexBaseSegment`); the reverse is not true, so the latest is the only
 *  choice from which the whole thread can be read. */
export function findCodexRecord(sessionId: string): string | null {
  return findCodexRecords(sessionId)[0] ?? null;
}

/** Other rollouts beside this one, for a record read from outside the host
 *  store — a copied or archived segment keeps its siblings next to it, and the
 *  store walk above would not see either. */
function codexSiblings(recordPath: string, id: string): string[] {
  const dir = dirname(recordPath);
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => !d.isDirectory() && d.name.endsWith('.jsonl') && d.name.includes(id))
      .map((d) => join(dir, d.name))
      .sort()
      .reverse();
  } catch { return []; }
}

/** The entries of the earlier record a continuation segment picks up FROM.
 *
 *  `session_meta.history_base` carries a byte offset as well as an ordinal, and
 *  the offset is what makes the join exact. The parent file runs PAST the cut —
 *  10, 11 and 9 entries past it on the three such threads on this machine, each
 *  an aborted turn written seconds before the resume — so ordinals
 *  base..base+10 exist in BOTH files with different content, and the ordinal
 *  alone would splice a tail that was never in the child's context. The
 *  parent's byte length through exactly `end_ordinal_exclusive` entries equals
 *  `end_byte_offset` on 3 of 3 (ward's measurement on H-3771).
 *
 *  So the cut IS the identification: the parent is the one candidate whose
 *  first `end_byte_offset` bytes are exactly `end_ordinal_exclusive` whole
 *  entries. `session_id` cannot do it — every segment of a thread carries the
 *  thread id as its own — and a filename match alone would accept the child
 *  itself. Anything else is refused by name rather than guessed at: a reading
 *  spliced from the wrong file would be worse than the stated gap it replaces. */
export interface CodexBaseSegment {
  path: string;
  entries: Record<string, unknown>[];
  /** Candidates that carried the thread id but were not the cut, with what each
   *  gave instead — so a refusal can be followed. */
  rejected: string[];
}

export function readCodexBaseSegment(
  recordPath: string,
  base: { thread_id: string | null; entries_before: number; byte_offset: number | null },
): CodexBaseSegment | { why: string } {
  if (base.thread_id === null) {
    return { why: 'the history_base names no thread id, so there is nothing to look the earlier record up by' };
  }
  // A thread id or nothing. `findCodexRecords` refuses a non-UUID id, but the
  // siblings beside the record are matched by `includes()`, so a crafted
  // `history_base.thread_id` of `""` or `"rollout"` named every `.jsonl` in
  // the directory and read each one to the stated offset — the cut keeps the
  // content right, and the reading is still a bounded read per sibling for an
  // id that cannot be a thread's (ward on H-3780, residual 2). Refused by
  // name, like the null case above.
  if (!UUID.test(base.thread_id)) {
    return { why: `the history_base names ${JSON.stringify(base.thread_id)} as its thread, which is not a session id, so nothing is looked up by it: matched as a filename fragment it would name every rollout beside this record rather than one thread's segments` };
  }
  if (base.byte_offset === null) {
    return { why: `the history_base for thread ${base.thread_id} carries no end_byte_offset, and the ordinal alone is not a cut: the earlier record runs past it, so ordinals at and after ${base.entries_before} exist in both files with different content` };
  }
  if (base.byte_offset > TRACE_BYTE_CEILING) {
    return { why: `the cut is at byte ${base.byte_offset} of the earlier record, past the ${TRACE_BYTE_CEILING}-byte ceiling this reads to, so its prefix is not read` };
  }
  const self = resolve(recordPath);
  // Resolved BEFORE the dedup, not after. The siblings are built from
  // `dirname(recordPath)` and keep its spelling, so a record passed as a
  // relative path put the same parent file in the list twice — once as
  // `X.jsonl` and once as `/abs/X.jsonl` from the store walk — and two
  // spellings of one file read as two records holding the cut, which is
  // refused. Every operator who cd'd into the store lost the reading (ward on
  // H-3780, residual 1).
  const candidates = [...new Set([...codexSiblings(recordPath, base.thread_id), ...findCodexRecords(base.thread_id)].map((p) => resolve(p)))]
    .filter((p) => p !== self);
  if (candidates.length === 0) {
    return { why: `no other rollout under ${join(codexHome(), 'sessions')} or beside this record names thread ${base.thread_id}. The host store is the host's: it is not versioned with our releases and nothing stops it being pruned` };
  }
  const rejected: string[] = [];
  const found: CodexBaseSegment[] = [];
  for (const path of candidates) {
    const read = readBounded(path, base.byte_offset);
    if (!read.ok) { rejected.push(`${path}: ${read.error}`); continue; }
    if (bytes(read.text) !== base.byte_offset) {
      rejected.push(`${path}: ${bytes(read.text)} bytes in all, short of the cut at ${base.byte_offset}`);
      continue;
    }
    // The cut is byte-exact on every real one, so a prefix that does not end a
    // line is not this thread's earlier record however well its name matches.
    if (!read.text.endsWith('\n')) {
      rejected.push(`${path}: byte ${base.byte_offset} falls inside an entry rather than at the end of one`);
      continue;
    }
    const lines = read.text.split('\n').filter((l) => l !== '');
    const entries: Record<string, unknown>[] = [];
    let unparseable = 0;
    for (const line of lines) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (record(parsed)) entries.push(parsed); else unparseable++;
      } catch { unparseable++; }
    }
    if (unparseable > 0) { rejected.push(`${path}: ${unparseable} of its first ${lines.length} entries did not parse`); continue; }
    if (entries.length !== base.entries_before) {
      rejected.push(`${path}: ${entries.length} entries up to the cut, not the ${base.entries_before} the base names`);
      continue;
    }
    found.push({ path, entries, rejected: [] });
  }
  if (found.length === 1) return { ...found[0]!, rejected };
  if (found.length > 1) {
    return { why: `${found.length} records name thread ${base.thread_id} and hold exactly ${base.entries_before} entries in their first ${base.byte_offset} bytes (${found.map((f) => f.path).join(', ')}), so which one this segment continues is not readable from the record, and none is read` };
  }
  return { why: `${candidates.length} record(s) name thread ${base.thread_id}, and none holds exactly ${base.entries_before} entries in its first ${base.byte_offset} bytes, which is the cut the base states: ${rejected.join('; ')}` };
}
