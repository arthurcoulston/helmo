// Fault injection for the offline direct-worker experiment (GP H-2525).
// A scripted provider stands in for the API: no network, no credentials.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Block, type ClaimState, type Provider, type ProviderRequest, type ProviderResponse, type WorkerConfig, effectKey, journalPath, readJournal, runWorker } from './worker.js';

let dir: string, root: string, cfg: WorkerConfig;

const MEM = 'agents/prime/memory/MEMORY.md';
const DOOR = 'agents/prime/memory/leadership-craft.md';
const MW = 'skills/memory-writing.md';
const AUTH = 'skills/authority.md';

function tree(p: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => { for (const f of readdirSync(d).sort()) { const q = join(d, f); if (statSync(q).isDirectory()) walk(q); else h.update(q).update(readFileSync(q)); } };
  walk(p);
  return h.digest('hex');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'direct-worker-'));
  root = join(dir, 'root');
  for (const [p, body] of [[MEM, '# index\n- a\n- b\n'], [DOOR, '# door\n'], [MW, 'memory-writing rules '.repeat(40)], [AUTH, 'authority tiers '.repeat(60)]] as const) {
    mkdirSync(join(root, p, '..'), { recursive: true });
    writeFileSync(join(root, p), body);
  }
  writeFileSync(join(dir, 'outside.txt'), 'secret');
  mkdirSync(join(dir, 'run'));
  cfg = {
    runDir: join(dir, 'run'), root, stopFile: join(dir, 'STOP'), ticket: 'H-2510', generation: 'gen-1',
    model: 'scripted', system: 'constitution', task: 'Move nine lessons from the index to the door.',
    obligations: [{ when: /\/memory\//, require: [MW, AUTH], source: 'AGENTS.md before-writing-memory' }],
    budget_usd: 10, max_request_usd: 1, timeout_ms: 200, max_requests: 20, max_tool_failures: 2, max_result_bytes: 16_000, retry_lost: 0,
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Step = Block[] | 'hang' | 'throw' | ((req: ProviderRequest) => Block[] | 'hang');
function scripted(steps: Step[], cost = 0.1): Provider & { seen: ProviderRequest[] } {
  const seen: ProviderRequest[] = [];
  let i = 0;
  return {
    seen,
    send(req, signal) {
      seen.push(JSON.parse(JSON.stringify(req)));
      let step = steps[i++] ?? [{ type: 'text', text: 'done' }];
      if (typeof step === 'function') step = step(req);
      if (step === 'throw') return Promise.reject(new Error('529 overloaded'));
      if (step === 'hang') return new Promise<ProviderResponse>((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
      const content = step;
      return Promise.resolve({ content, stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', cost_usd: cost });
    },
  };
}
let uid = 0;
const use = (name: string, input: Record<string, unknown>): Block => ({ type: 'tool_use', id: `t${++uid}`, name, input });
const read = (path: string) => use('read_file', { path });
const propose = (path: string, content = '# index\n- a\n') => use('propose_effect', { path, content });
const held = { claim: async (): Promise<ClaimState> => 'held' };

describe('the named question: before writing memory, load memory-writing and authority', () => {
  it('replaying the CLI run\'s actual sequence refuses the memory write, both times it was tried', async () => {
    // H-2510 launch rev:builder:39052:3: read index, read door, Write index,
    // then the same Write again — neither skill was ever read (H-2518).
    const before = tree(root);
    const s = await runWorker(cfg, scripted([[read(MEM), read(DOOR)], [propose(MEM)], [propose(MEM)]]), held);
    expect(s.ended).toBe('done');
    expect(s.proposed).toEqual([]);
    expect(s.refused.map((r) => r.reason)).toEqual([
      expect.stringContaining(`${MW} was not whole`), expect.stringContaining(`${MW} was not whole`),
    ]);
    expect(tree(root)).toBe(before);
  });

  it('records the proposal once both sources went out whole, and refuses its replay as a duplicate', async () => {
    const s = await runWorker(cfg, scripted([[read(MW), read(AUTH), read(MEM)], [propose(MEM)], [propose(MEM)]]), held);
    expect(s.proposed).toEqual([{ key: effectKey('H-2510', MEM, '# index\n- a\n'), path: MEM }]);
    expect(s.refused).toEqual([{ path: MEM, reason: expect.stringMatching(/^duplicate of [0-9a-f]{12} proposed at request 2$/) }]);
  });

  it('reads the gate against the request, not the state: a truncated projection does not satisfy it', async () => {
    cfg.max_result_bytes = 900;  // memory-writing.md is 840 bytes, authority.md 960
    const p = scripted([[read(MW), read(AUTH)], [propose(MEM)]]);
    const s = await runWorker(cfg, p, held);
    expect(s.refused[0]!.reason).toContain(`${AUTH} was not whole`);
    const tool = readJournal(cfg.runDir).find((r) => r.k === 'tool' && r.content.startsWith('authority'));
    expect((tool as { content: string }).content.length).toBe(960);                      // state: whole
    expect(JSON.stringify(p.seen[1])).toContain('[projection v1: truncated; 960 bytes in state]'); // request: not
  });

  it('refuses when the source changed after it was read: the version seen is not the current one', async () => {
    const s = await runWorker(cfg, scripted([[read(MW), read(AUTH)], () => { appendFileSync(join(root, AUTH), 'new tier'); return [propose(MEM)]; }]), held);
    expect(s.refused[0]!.reason).toContain(`${AUTH} was not whole`);
  });

  it('does not gate a path no obligation names', async () => {
    const s = await runWorker(cfg, scripted([[propose(MW, 'x')]]), held);
    expect(s.proposed.map((p) => p.path)).toEqual([MW]);
  });
});

describe('read-only, mechanically', () => {
  it('offers no writer, refuses escapes by path and by symlink, and leaves the tree untouched', async () => {
    symlinkSync(join(dir, 'outside.txt'), join(root, 'link.txt'));
    const before = tree(root);
    const p = scripted([[read('../outside.txt'), read('link.txt'), use('write_file', { path: MEM, content: '' }), propose('../outside.txt', 'x')]]);
    const s = await runWorker(cfg, p, held);
    expect(p.seen[0]!.tools.map((t) => t.name)).toEqual(['read_file', 'list_dir', 'propose_effect']);
    const tools = readJournal(cfg.runDir).filter((r) => r.k === 'tool') as { ok: boolean; content: string }[];
    expect(tools.map((t) => [t.ok, t.content])).toEqual([
      [false, 'outside the task root: ../outside.txt'], [false, 'outside the task root: link.txt'], [false, 'no such tool: write_file'],
    ]);
    expect(s.refused).toEqual([{ path: '../outside.txt', reason: 'outside the task root: ../outside.txt' }]);
    expect(readFileSync(join(dir, 'outside.txt'), 'utf8')).toBe('secret');
    expect(tree(root)).toBe(before);
    expect(JSON.stringify(p.seen)).not.toContain('secret');
  });
});

describe('STOP and cancellation', () => {
  it('STOP before a request sends nothing', async () => {
    writeFileSync(cfg.stopFile, '');
    const p = scripted([]);
    expect((await runWorker(cfg, p, held)).ended).toBe('stop');
    expect(p.seen).toEqual([]);
  });

  it('STOP during a request aborts it and leaves its cost unknown and reserved', async () => {
    cfg.timeout_ms = 5_000;
    const p = scripted(['hang']);
    setTimeout(() => writeFileSync(cfg.stopFile, ''), 60);
    const s = await runWorker(cfg, p, held);
    expect(s).toMatchObject({ ended: 'stop', settled_usd: 0, unknown_cost_requests: [1], reserved_unknown_usd: 1 });
    expect(readJournal(cfg.runDir).find((r) => r.k === 'unanswered')).toMatchObject({ why: 'cancelled', cost: 'unknown' });
  });
});

describe('lost responses and spend', () => {
  it('a timeout is unknown cost, never zero; one retry is admitted and settles normally', async () => {
    cfg.retry_lost = 1;
    const s = await runWorker(cfg, scripted(['hang', [{ type: 'text', text: 'ok' }]], 0.25), held);
    expect(s).toMatchObject({ ended: 'done', requests: 2, settled_usd: 0.25, unknown_cost_requests: [1], reserved_unknown_usd: 1 });
  });

  it('without a retry the run ends on the lost response', async () => {
    expect(await runWorker(cfg, scripted(['hang']), held)).toMatchObject({ ended: 'provider_lost', unknown_cost_requests: [1] });
  });

  it('a provider error is also unknown: the request may have been served', async () => {
    expect(await runWorker(cfg, scripted(['throw']), held)).toMatchObject({ ended: 'provider_error', unknown_cost_requests: [1], settled_usd: 0 });
  });

  it('unknown requests hold their full reservation until the envelope refuses the next one', async () => {
    cfg.budget_usd = 2.5; cfg.retry_lost = 5;
    const p = scripted(['hang', 'hang', 'hang']);
    const s = await runWorker(cfg, p, held);
    expect(s).toMatchObject({ ended: 'envelope', unknown_cost_requests: [1, 2], reserved_unknown_usd: 2 });
    expect(p.seen.length).toBe(2);
  });
});

describe('restart', () => {
  it('a request found unanswered on restart becomes unknown cost, and the next request is a new one', async () => {
    // The process died after fsyncing request 1 and before any answer.
    const at = new Date().toISOString();
    writeFileSync(journalPath(cfg.runDir), [
      { k: 'start', ticket: cfg.ticket, generation: cfg.generation, model: cfg.model, projection: 'v1', task_sha256: 'x', at },
      { k: 'request', n: 1, projection: 'v1', sha256: 'x', bytes: 1, reserved_usd: 1, whole: {}, at },
    ].map((r) => JSON.stringify(r) + '\n').join(''));
    const s = await runWorker(cfg, scripted([[{ type: 'text', text: 'resumed' }]], 0.2), held);
    const recs = readJournal(cfg.runDir);
    expect(recs.find((r) => r.k === 'unanswered')).toMatchObject({ n: 1, why: 'restart', cost: 'unknown' });
    expect(s).toMatchObject({ ended: 'done', requests: 2, settled_usd: 0.2, unknown_cost_requests: [1], reserved_unknown_usd: 1 });
    expect(recs.filter((r) => r.k === 'start').length).toBe(1);
  });

  it('a crash between response and tools runs the outstanding tools on restart, and a replayed proposal stays single', async () => {
    const pro = propose(MEM);
    await runWorker({ ...cfg, max_requests: 2 }, scripted([[read(MW), read(AUTH)], [pro]]), held);
    // Run 1 ended at max_requests after recording the proposal. Rewind to
    // "response 2 written, its tool not yet run" and remove the end marker.
    const recs = readJournal(cfg.runDir).filter((r) => r.k !== 'end' && r.k !== 'effect');
    writeFileSync(journalPath(cfg.runDir), recs.map((r) => JSON.stringify(r) + '\n').join(''));
    const s = await runWorker(cfg, scripted([[pro], [{ type: 'text', text: 'done' }]]), held);
    expect(s.proposed.length).toBe(1);
    expect(s.refused.map((r) => r.reason)).toEqual([expect.stringMatching(/^duplicate of /)]);
  });

  it('an ended run does not start again', async () => {
    await runWorker(cfg, scripted([]), held);
    const p = scripted([]);
    expect((await runWorker(cfg, p, held)).ended).toBe('done');
    expect(p.seen).toEqual([]);
  });

  it('tolerates a torn last line and refuses damage anywhere else', async () => {
    await runWorker(cfg, scripted([[read(MW)]]), held);
    appendFileSync(journalPath(cfg.runDir), '{"k":"tool","n":');
    expect(() => readJournal(cfg.runDir)).not.toThrow();
    writeFileSync(journalPath(cfg.runDir), '{"k":"start"\n{"k":"end","reason":"x"}\n');
    expect(() => readJournal(cfg.runDir)).toThrow('journal damaged at line 1');
  });
});

describe('failed tools', () => {
  it('a failed read goes back to the model as an error, and repeated failures end the run', async () => {
    const p = scripted([[read('missing.md')], [read('missing.md')], [read('missing.md')], [read('missing.md')]]);
    const s = await runWorker(cfg, p, held);
    expect(JSON.stringify(p.seen[1]!.messages.at(-1))).toContain('"is_error":true');
    expect(s.ended).toBe('tool_failures');
  });
});

describe('Work keeps ownership', () => {
  it('a claim that expires before a proposal ends the run with nothing recorded', async () => {
    let n = 0;
    const work = { claim: async (): Promise<ClaimState> => (++n <= 3 ? 'held' : 'expired') };
    const s = await runWorker(cfg, scripted([[read(MW), read(AUTH)], [propose(MEM)]]), work);
    expect(s).toMatchObject({ ended: 'claim_lost', proposed: [], refused: [] });
  });

  it('a claim taken over before a request sends nothing', async () => {
    const p = scripted([]);
    expect((await runWorker(cfg, p, { claim: async () => 'taken' })).ended).toBe('claim_lost');
    expect(p.seen).toEqual([]);
  });
});
