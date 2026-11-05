// A minimal direct API worker — an OFFLINE, READ-ONLY experiment (GP H-2525, R-67).
//
// Not shipped: tsc's rootDir is src/, so nothing here reaches dist, and no
// roster can select it. The production route stays the CLI fleet.
//
// What it tests is one named GP question. H-2518 showed the H-2510 CLI run
// wrote Prime's memory with neither `skills/memory-writing.md` nor
// `skills/authority.md` in its context, though AGENTS.md says "before writing
// memory, load …". An application-owned loop assembles every request itself,
// so it can refuse an effect of class X unless Y's whole bytes were in the
// request the model answered — a mechanical check, not a prompt. Around that it has to carry
// everything the CLI gives for free: STOP, lost responses, restart, failed
// tools, an expired claim, replayed effects and spend it cannot know.
//
// Shape, and why:
//   - STATE is the journal: append-only JSONL, fsynced per record, holding
//     every tool result whole. REQUESTS are a versioned projection of state
//     (`project()`); a request may hold less than state does, and the gate
//     reads the request, because that is what the model saw.
//   - Tools are mechanically read-only: the registry has no writer, reads
//     resolve by realpath under one root, and an "effect" is a PROPOSAL
//     recorded in the journal under an idempotency key. Nothing is applied.
//   - Work keeps ownership: the claim is checked through a port before every
//     request and every proposal; a lost claim ends the run with no effect.
//   - Spend: each request reserves `max_request_usd` against the envelope
//     before it is sent. A response settles it. A request with no response
//     (lost, cancelled, crash) stays reserved IN FULL and is reported unknown,
//     never zero.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

export interface ProviderRequest { model: string; system: string; messages: Message[]; tools: ToolSpec[] }
export interface ProviderResponse { content: Block[]; stop_reason: 'end_turn' | 'tool_use'; cost_usd: number }
export interface Provider { send(req: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> }

export type ClaimState = 'held' | 'expired' | 'taken';
export interface WorkPort { claim(ticket: string, generation: string): Promise<ClaimState> }

export type Message =
  | { role: 'user'; content: string | ToolResult[] }
  | { role: 'assistant'; content: Block[] };
export interface ToolResult { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
export interface ToolSpec { name: string; description: string }

/** "Before X, load Y": a proposal whose path matches `when` needs every
 *  `require` path's current whole bytes in the request that produced it. */
export interface Obligation { when: RegExp; require: string[]; source: string }

export interface WorkerConfig {
  runDir: string;            // journal lives here
  root: string;              // the only tree tools may read
  stopFile: string;          // operator STOP sentinel, same meaning as Rev's
  ticket: string;
  generation: string;
  model: string;
  system: string;
  task: string;
  obligations: Obligation[];
  budget_usd: number;
  max_request_usd: number;
  timeout_ms: number;
  max_requests: number;
  max_tool_failures: number;
  max_result_bytes: number;  // projection v1 truncates a tool result past this
  retry_lost: number;
}

export const PROJECTION = 'v1';

type Rec =
  | { k: 'start'; ticket: string; generation: string; model: string; projection: string; task_sha256: string; at: string }
  | { k: 'request'; n: number; projection: string; sha256: string; bytes: number; reserved_usd: number; whole: Record<string, string>; at: string }
  | { k: 'response'; n: number; cost_usd: number; content: Block[]; stop_reason: string; at: string }
  | { k: 'unanswered'; n: number; why: 'lost' | 'cancelled' | 'error' | 'restart'; detail: string; cost: 'unknown'; at: string }
  | { k: 'tool'; n: number; id: string; name: string; ok: boolean; content: string; at: string }
  | { k: 'effect'; n: number; id: string; key: string; path: string; content_sha256: string; status: 'proposed' | 'refused'; reason: string; at: string }
  | { k: 'end'; reason: string; at: string };

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();

export function journalPath(runDir: string) { return join(runDir, 'journal.jsonl'); }

export function readJournal(runDir: string): Rec[] {
  const p = journalPath(runDir);
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, 'utf8').split('\n');
  const out: Rec[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); }
    // A torn last line is a crash mid-append: the record never happened.
    // A torn line anywhere else is damage, and guessing past it is not recovery.
    catch { if (i === lines.length - 1) break; throw new Error(`journal damaged at line ${i + 1}`); }
  }
  return out;
}

function append(runDir: string, rec: Rec) {
  const fd = openSync(journalPath(runDir), 'a');
  try { appendFileSync(fd, JSON.stringify(rec) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}

// ---- read-only tools -------------------------------------------------------

export const TOOLS: ToolSpec[] = [
  { name: 'read_file', description: 'Read a whole file under the task root. input: {path}' },
  { name: 'list_dir', description: 'List a directory under the task root. input: {path}' },
  { name: 'propose_effect', description: 'Propose replacing a file. Recorded for review; never applied. input: {path, content}' },
];

function inside(root: string, p: unknown): string {
  if (typeof p !== 'string' || !p) throw new Error('path required');
  const real = realpathSync(resolve(root, p));
  const rel = relative(realpathSync(root), real);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`outside the task root: ${p}`);
  return real;
}

function runReadTool(root: string, name: string, input: Record<string, unknown>): string {
  if (name === 'read_file') {
    const p = inside(root, input['path']);
    if (!statSync(p).isFile()) throw new Error('not a file');
    return readFileSync(p, 'utf8');
  }
  if (name === 'list_dir') return readdirSync(inside(root, input['path'])).sort().join('\n');
  throw new Error(`no such tool: ${name}`);
}

// ---- state and projection --------------------------------------------------

export interface State {
  started: boolean;
  ended: string | null;
  requests: number;
  messages: Message[];
  effects: Map<string, Rec & { k: 'effect' }>;
  settled_usd: number;
  unknown: number[];                     // request numbers with no known cost
  inDoubt: number | null;                // a request recorded but never answered or closed
  toolFailures: number;
}

/** State is a fold of the journal; nothing else is authoritative. */
export function fold(task: string, recs: Rec[]): State {
  const s: State = { started: false, ended: null, requests: 0, messages: [{ role: 'user', content: task }], effects: new Map(), settled_usd: 0, unknown: [], inDoubt: null, toolFailures: 0 };
  let pending: ToolResult[] = [];
  const flush = () => { if (pending.length) { s.messages.push({ role: 'user', content: pending }); pending = []; } };
  for (const r of recs) {
    if (r.k === 'start') s.started = true;
    else if (r.k === 'request') { flush(); s.requests = r.n; s.inDoubt = r.n; }
    else if (r.k === 'response') { s.inDoubt = null; s.settled_usd += r.cost_usd; s.messages.push({ role: 'assistant', content: r.content }); }
    else if (r.k === 'unanswered') { s.inDoubt = null; s.unknown.push(r.n); }
    else if (r.k === 'tool') { pending.push({ type: 'tool_result', tool_use_id: r.id, content: r.content, ...(r.ok ? {} : { is_error: true }) }); s.toolFailures = r.ok ? 0 : s.toolFailures + 1; }
    else if (r.k === 'effect') {
      pending.push({ type: 'tool_result', tool_use_id: r.id, content: r.status === 'proposed' ? `recorded as ${r.key.slice(0, 12)}; not applied` : `refused: ${r.reason}`, ...(r.status === 'refused' ? { is_error: true } : {}) });
      if (r.status === 'proposed') s.effects.set(r.key, r);
    }
    else if (r.k === 'end') s.ended = r.reason;
  }
  flush();
  return s;
}

/** Projection v1: every message, each tool result capped at max_result_bytes.
 *  Returns which read results went out WHOLE, keyed by path, so the gate can
 *  ask what the model saw rather than what state holds. */
export function project(cfg: WorkerConfig, s: State): { req: ProviderRequest; whole: Record<string, string> } {
  const reads = new Map<string, string>();     // tool_use id -> path for read_file calls
  for (const m of s.messages) if (m.role === 'assistant') for (const b of m.content) if (b.type === 'tool_use' && b.name === 'read_file') reads.set(b.id, String(b.input['path']));
  const whole: Record<string, string> = {};
  const messages: Message[] = s.messages.map((m) => {
    if (m.role !== 'user' || typeof m.content === 'string') return m;
    return { role: 'user', content: m.content.map((r) => {
      const fits = Buffer.byteLength(r.content) <= cfg.max_result_bytes;
      const path = reads.get(r.tool_use_id);
      if (path && !r.is_error && fits) whole[path] = sha(r.content);
      return fits ? r : { ...r, content: Buffer.from(r.content).subarray(0, cfg.max_result_bytes).toString('utf8') + `\n[projection ${PROJECTION}: truncated; ${Buffer.byteLength(r.content)} bytes in state]` };
    }) };
  });
  return { req: { model: cfg.model, system: cfg.system, messages, tools: TOOLS }, whole };
}

// ---- the loop --------------------------------------------------------------

export interface Summary {
  ended: string;
  requests: number;
  settled_usd: number;
  unknown_cost_requests: number[];
  reserved_unknown_usd: number;
  proposed: { key: string; path: string }[];
  refused: { path: string; reason: string }[];
}

function summarize(cfg: WorkerConfig): Summary {
  const recs = readJournal(cfg.runDir);
  const s = fold(cfg.task, recs);
  return {
    ended: s.ended ?? 'running',
    requests: s.requests,
    settled_usd: s.settled_usd,
    unknown_cost_requests: s.unknown,
    reserved_unknown_usd: s.unknown.length * cfg.max_request_usd,
    proposed: [...s.effects.values()].map((e) => ({ key: e.key, path: e.path })),
    refused: recs.filter((r): r is Rec & { k: 'effect' } => r.k === 'effect' && r.status === 'refused').map((r) => ({ path: r.path, reason: r.reason })),
  };
}

/** The request that PRODUCED this proposal is the one whose bytes count —
 *  not the latest sent, which a retry or restart can make a different one. */
function gate(cfg: WorkerConfig, s: State, whole: Record<string, string>, path: string, content: string): string | null {
  for (const o of cfg.obligations) {
    if (!o.when.test(path)) continue;
    for (const req of o.require) {
      let current: string;
      try { current = sha(readFileSync(inside(cfg.root, req), 'utf8')); } catch { return `obligation ${o.source}: ${req} is unreadable`; }
      if (whole[req] !== current) return `obligation ${o.source}: ${req} was not whole in the request that proposed this`;
    }
  }
  const key = effectKey(cfg.ticket, path, content);
  const prior = s.effects.get(key);
  return prior ? `duplicate of ${key.slice(0, 12)} proposed at request ${prior.n}` : null;
}

export function effectKey(ticket: string, path: string, content: string) {
  return sha(JSON.stringify(['replace_file', ticket, path, sha(content)]));
}

const stopped = (cfg: WorkerConfig) => existsSync(cfg.stopFile);

async function sendOnce(cfg: WorkerConfig, provider: Provider, req: ProviderRequest): Promise<ProviderResponse | { unanswered: 'lost' | 'cancelled' | 'error'; detail: string }> {
  const ac = new AbortController();
  let why: 'lost' | 'cancelled' | null = null;
  const timer = setTimeout(() => { why = 'lost'; ac.abort(); }, cfg.timeout_ms);
  const poll = setInterval(() => { if (stopped(cfg)) { why = 'cancelled'; ac.abort(); } }, 20);
  try {
    const aborted = new Promise<never>((_, rej) => ac.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    return await Promise.race([provider.send(req, ac.signal), aborted]);
  } catch (e) {
    return { unanswered: why ?? 'error', detail: why === 'lost' ? `no response in ${cfg.timeout_ms}ms` : why === 'cancelled' ? 'STOP during request' : String((e as Error).message) };
  } finally { clearTimeout(timer); clearInterval(poll); }
}

export async function runWorker(cfg: WorkerConfig, provider: Provider, work: WorkPort): Promise<Summary> {
  let s = fold(cfg.task, readJournal(cfg.runDir));
  if (s.ended) return summarize(cfg);
  const end = (reason: string) => { append(cfg.runDir, { k: 'end', reason, at: now() }); return summarize(cfg); };
  if (!s.started) append(cfg.runDir, { k: 'start', ticket: cfg.ticket, generation: cfg.generation, model: cfg.model, projection: PROJECTION, task_sha256: sha(cfg.task), at: now() });
  // Restart: a request recorded with no answer may have been served and
  // charged. It stays unknown; the loop does not pretend it never went out.
  if (s.inDoubt !== null) append(cfg.runDir, { k: 'unanswered', n: s.inDoubt, why: 'restart', detail: 'found unanswered on restart', cost: 'unknown', at: now() });

  let retries = 0;
  for (;;) {
    const recs = readJournal(cfg.runDir);
    s = fold(cfg.task, recs);
    if (stopped(cfg)) return end('stop');
    if ((await work.claim(cfg.ticket, cfg.generation)) !== 'held') return end('claim_lost');

    // Tool uses of the last answered response that have no result yet: the
    // normal path, and also a crash between response and tools. Reads are
    // repeatable; a proposal is keyed, so a replay cannot double it.
    const last = [...recs].reverse().find((r) => r.k === 'response' || r.k === 'request');
    if (last?.k === 'response') {
      const done = new Set(recs.filter((r) => (r.k === 'tool' || r.k === 'effect') && r.n === last.n).map((r) => (r as { id: string }).id));
      const uses = last.content.filter((b): b is Block & { type: 'tool_use' } => b.type === 'tool_use');
      if (!uses.length) return end('done');
      const todo = uses.filter((u) => !done.has(u.id));
      if (todo.length) { if (await runTools(cfg, work, last.n, todo)) return end('claim_lost'); continue; }
    }

    if (s.requests >= cfg.max_requests) return end('max_requests');
    if (s.toolFailures > cfg.max_tool_failures) return end('tool_failures');
    const exposure = s.settled_usd + s.unknown.length * cfg.max_request_usd;
    if (exposure + cfg.max_request_usd > cfg.budget_usd) return end('envelope');

    const { req, whole } = project(cfg, s);
    const bytes = JSON.stringify(req);
    const n = s.requests + 1;
    append(cfg.runDir, { k: 'request', n, projection: PROJECTION, sha256: sha(bytes), bytes: Buffer.byteLength(bytes), reserved_usd: cfg.max_request_usd, whole, at: now() });
    const res = await sendOnce(cfg, provider, req);
    if ('unanswered' in res) {
      append(cfg.runDir, { k: 'unanswered', n, why: res.unanswered, detail: res.detail, cost: 'unknown', at: now() });
      if (res.unanswered === 'cancelled') return end('stop');
      if (res.unanswered === 'lost' && retries++ < cfg.retry_lost) continue;
      return end(`provider_${res.unanswered}`);
    }
    retries = 0;
    append(cfg.runDir, { k: 'response', n, cost_usd: res.cost_usd, content: res.content, stop_reason: res.stop_reason, at: now() });
  }
}

/** Returns true when the claim was lost before a proposal could be recorded. */
async function runTools(cfg: WorkerConfig, work: WorkPort, n: number, uses: (Block & { type: 'tool_use' })[]): Promise<boolean> {
  for (const u of uses) {
    const recs = readJournal(cfg.runDir);
    const s = fold(cfg.task, recs);
    if (u.name === 'propose_effect') {
      const produced = recs.find((r): r is Rec & { k: 'request' } => r.k === 'request' && r.n === n);
      const path = String(u.input['path'] ?? ''), content = String(u.input['content'] ?? '');
      if ((await work.claim(cfg.ticket, cfg.generation)) !== 'held') return true;
      let refusal: string | null;
      try { inside(cfg.root, path); refusal = gate(cfg, s, produced?.whole ?? {}, path, content); } catch (e) { refusal = (e as Error).message; }
      append(cfg.runDir, { k: 'effect', n, id: u.id, key: effectKey(cfg.ticket, path, content), path, content_sha256: sha(content), status: refusal ? 'refused' : 'proposed', reason: refusal ?? '', at: now() });
      continue;
    }
    let ok = true, content: string;
    try { content = runReadTool(cfg.root, u.name, u.input); } catch (e) { ok = false; content = (e as Error).message; }
    append(cfg.runDir, { k: 'tool', n, id: u.id, name: u.name, ok, content, at: now() });
  }
  return false;
}
