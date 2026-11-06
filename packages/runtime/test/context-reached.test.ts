// The acceptance for the source-reach reading (GP H-2518).
//
// Each case is a question an operator asks of a real run, answered over a
// disposable claude record in the shape context-trace reads (base/keep/tail
// requests and retained blobs, claude-code 2.1.300), against a disposable git
// repository holding the sources. Two kinds of case matter most and come in
// pairs: a positive control that a read IS seen at the extent it had, and a
// negative control that a partial read is never reported whole and an
// unreadable record never reports an absence.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contextReach, renderContextReach, type ContextReach, type SourceReach } from '../src/context-reached.js';

let dir: string;
let repo: string;
let oldCommit: string;
const SESSION = 'bbbbbbbb-1111-2222-3333-444444444444';
const NOTES = Array.from({ length: 12 }, (_, i) => `line ${i + 1} of the guidance about writing memory`).join('\n') + '\n';
const RULES_OLD = '# Rules\n\nThe first version of the rules file.\nIt says one thing about authority.\n';
const RULES_NOW = '# Rules\n\nThe second version of the rules file.\nIt says another thing about authority.\n';
const FRONT = '---\ncap_tokens: 400\n---\n# Shim\n\nSessions commit and push their own work.\nA claimed ticket authorizes records.\n';
const SHORT = 'only three lines here in total\nthe second of the three lines\nand the third line closes it\n';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'rev-reach-'));
  repo = join(dir, 'team');
  mkdirSync(join(repo, 'skills'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 't');
  writeFileSync(join(repo, 'skills/notes.md'), NOTES);
  writeFileSync(join(repo, 'skills/rules.md'), RULES_OLD);
  writeFileSync(join(repo, 'CLAUDE.md'), FRONT);
  writeFileSync(join(repo, 'short.md'), SHORT);
  writeFileSync(join(repo, 'never.md'), 'a file nobody reads in this session\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  oldCommit = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'skills/rules.md'), RULES_NOW);
  git('commit', '-qam', 'second');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const numbered = (text: string, from = 1) => text.replace(/\n$/, '').split('\n').map((l, i) => `${String(i + from).padStart(6)}\t${l}`).join('\n');

interface Turn { use: Record<string, unknown>; tool: string; result: string; error?: boolean }

/** A session: the startup context, then one call per tool turn. `compactAfter`
 *  puts a boundary after that many turns and rebases the next call onto the
 *  first two messages, the way a real compaction drops the turns before it.
 *  `unreadable` references a message no blob is retained for. */
function session(turns: Turn[], over: { startup?: string; compactAfter?: number; unreadable?: boolean } = {}): unknown[] {
  const entries: unknown[] = [{
    type: 'api-request-shape', sessionId: SESSION, shapeHash: 's0', timestamp: '2026-11-05T15:00:00.000Z', version: '2.1.300',
    shape: { system: [{ type: 'text', text: 'host block' }, { type: 'text', text: 'the composed constitution' }], tools: [{ name: 'Read' }, { name: 'Bash' }] },
  }];
  const blob = (hash: string, role: string, content: unknown[]) => entries.push({ type: 'api-request-blob', sessionId: SESSION, hash, message: { role, content } });
  blob('m0', 'user', [{ type: 'text', text: over.startup ?? 'the iteration prompt' }]);
  blob('m1', 'system', [{ type: 'text', text: '<system-reminder>env</system-reminder>' }]);
  const lists: string[][] = [['m0', 'm1']];
  const reqs: unknown[] = [];
  const req = (i: number, base: number | null, keep: number, tail: string[]) => reqs.push({
    type: 'api-request', sessionId: SESSION, id: `r${i}`, timestamp: `2026-11-05T15:00:${String(10 + i * 2).padStart(2, '0')}.000Z`,
    version: '2.1.300', shapeHash: 's0', params: { model: 'claude-opus-5-5' }, ...(base === null ? {} : { base: `r${base}` }), keep, tail,
  });
  req(0, null, 0, ['m0', 'm1']);
  turns.forEach((t, k) => {
    const a = `a${k}`;
    const u = `u${k}`;
    blob(a, 'assistant', [{ type: 'tool_use', id: `t${k}`, name: t.tool, input: t.use }]);
    blob(u, 'user', [{ type: 'tool_result', tool_use_id: `t${k}`, content: t.result, ...(t.error ? { is_error: true } : {}) }]);
    const prev = lists[lists.length - 1]!;
    if (over.compactAfter !== undefined && k === over.compactAfter) {
      reqs.push({
        type: 'system', subtype: 'compact_boundary', sessionId: SESSION, timestamp: `2026-11-05T15:00:${String(10 + (k + 1) * 2 - 1).padStart(2, '0')}.000Z`,
        compactMetadata: { trigger: 'auto', preTokens: 9000, postTokens: 900 },
      });
      lists.push([...prev.slice(0, 2), a, u]);
      req(k + 1, k, 2, [a, u]);
    } else {
      lists.push([...prev, a, u]);
      req(k + 1, k, prev.length, [a, u]);
    }
  });
  if (over.unreadable) {
    const prev = lists[lists.length - 1]!;
    req(turns.length + 1, turns.length, prev.length, ['nowhere']);
  }
  return [...entries, ...reqs];
}

const write = (name: string, entries: unknown[]): string => {
  const path = join(dir, name);
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return path;
};

const ask = (record: string | null, paths: string[], over: Parameters<typeof contextReach>[2] = {}): ContextReach => {
  const r = contextReach(record, paths.map((p) => ({ path: join(repo, p), configured: ['asked'] })), { cwd: repo, ...over });
  if ('error' in r) throw new Error(r.error);
  return r;
};
const of = (r: ContextReach, p: string): SourceReach => r.sources.find((s) => s.path === join(repo, p))!;

describe('a source read whole', () => {
  it('a whole Read is reached_whole at the exact version the bytes match', () => {
    const r = ask(write('whole.jsonl', session([{ tool: 'Read', use: { file_path: join(repo, 'skills/notes.md') }, result: numbered(NOTES) }])), ['skills/notes.md']);
    const s = of(r, 'skills/notes.md');
    expect(s.verdict).toBe('reached_whole');
    expect(s.deliveries[0]!.extent).toBe('whole');
    expect(s.deliveries[0]!.version!.label).toMatch(/^team@/);
    expect(s.deliveries[0]!.shape).toBe('read with no range');
    expect(s.obeyed).toBe('not_determinable');
  });

  it('a cat inside a compound command is whole, and says it was compound', () => {
    const r = ask(write('compound.jsonl', session([{
      tool: 'Bash', use: { command: `cd ${repo} && git status --short && cat skills/notes.md && echo ----` }, result: `M x\n${NOTES}----`,
    }])), ['skills/notes.md']);
    const d = of(r, 'skills/notes.md').deliveries[0]!;
    expect(d.extent).toBe('whole');
    expect(d.shape).toBe('cat in a 4-part compound command');
  });

  it('a tail that covers a short file is whole: extent is read off content, not the command', () => {
    const r = ask(write('tail-all.jsonl', session([{ tool: 'Bash', use: { command: `tail -30 ${join(repo, 'short.md')}` }, result: SHORT }])), ['short.md']);
    expect(of(r, 'short.md').verdict).toBe('reached_whole');
  });
});

describe('a source read in part is never reported whole', () => {
  it('a ranged Read is partial with its line range named', () => {
    const lines = NOTES.split('\n').slice(3, 7).join('\n');
    const r = ask(write('range.jsonl', session([{ tool: 'Read', use: { file_path: join(repo, 'skills/notes.md'), offset: 4, limit: 4 }, result: numbered(lines, 4) }])), ['skills/notes.md']);
    const s = of(r, 'skills/notes.md');
    expect(s.verdict).toBe('reached_partial');
    expect(s.deliveries[0]!.shape).toBe('read lines 4-7');
    expect(s.deliveries[0]!.evidence).toMatch(/^4 of .* 12 substantive lines/);
  });

  it('a head through a pipe is partial; a transform that changes every line returns none of the file', () => {
    const r = ask(write('piped.jsonl', session([
      { tool: 'Bash', use: { command: `head -3 ${join(repo, 'skills/notes.md')} | cat -A` }, result: NOTES.split('\n').slice(0, 3).join('\n') },
      { tool: 'Bash', use: { command: `head -3 ${join(repo, 'skills/rules.md')} | tr a-z A-Z` }, result: RULES_NOW.toUpperCase() },
    ])), ['skills/notes.md', 'skills/rules.md']);
    expect(of(r, 'skills/notes.md').verdict).toBe('reached_partial');
    expect(of(r, 'skills/notes.md').deliveries[0]!.shape).toBe('head (piped)');
    const rules = of(r, 'skills/rules.md');
    expect(rules.verdict).toBe('mentioned_only');
    expect(rules.deliveries[0]!.extent).toBe('none');
  });

  it('an errored read and a write are mentions, not reads', () => {
    const r = ask(write('errors.jsonl', session([
      { tool: 'Read', use: { file_path: join(repo, 'skills/notes.md') }, result: 'File does not exist.', error: true },
      { tool: 'Write', use: { file_path: join(repo, 'skills/notes.md'), content: 'x' }, result: 'refused by a hook', error: true },
    ])), ['skills/notes.md']);
    const s = of(r, 'skills/notes.md');
    expect(s.verdict).toBe('mentioned_only');
    expect(s.deliveries.map((d) => d.extent)).toEqual(['failed', 'failed']);
  });

  it('an instruction file the host loaded without its frontmatter is reached_body, not whole', () => {
    const body = FRONT.replace(/^---\n[\s\S]*?\n---\n+/, '');
    const r = ask(write('front.jsonl', session([], { startup: `Contents of ${join(repo, 'CLAUDE.md')}:\n\n${body}` })), ['CLAUDE.md']);
    const s = of(r, 'CLAUDE.md');
    expect(s.verdict).toBe('reached_body');
    expect(s.deliveries[0]!.extent).toBe('whole_body');
    expect(s.deliveries[0]!.shape).toBe('at launch, in message 0 (user, retained)');
  });
});

describe('which version reached it', () => {
  it('bytes of a superseded commit are named as that commit, not as today\'s file', () => {
    const r = ask(write('old.jsonl', session([{ tool: 'Read', use: { file_path: join(repo, 'skills/rules.md') }, result: numbered(RULES_OLD) }])), ['skills/rules.md']);
    expect(of(r, 'skills/rules.md').deliveries[0]!.version!.label).toBe(`team@${oldCommit.slice(0, 8)}`);
  });

  it('bytes matching no known version say so rather than borrowing one', () => {
    const r = ask(write('unknown-version.jsonl', session([{ tool: 'Read', use: { file_path: join(repo, 'short.md') }, result: numbered('only three lines here in total\nan edit nobody committed\n') }])), ['short.md']);
    const s = of(r, 'short.md');
    expect(s.verdict).toBe('reached_partial');
    expect(s.deliveries[0]!.extent).toBe('partial');
  });
});

describe('absence is claimed only over a complete record', () => {
  it('a source nothing named, over a whole readable record, is not_in_record', () => {
    const r = ask(write('absent.jsonl', session([{ tool: 'Read', use: { file_path: join(repo, 'short.md') }, result: numbered(SHORT) }])), ['never.md']);
    expect(r.completeness).toBeNull();
    expect(of(r, 'never.md').verdict).toBe('not_in_record');
  });

  it('the same question over a record with an unreadable part is unknown, with the reason', () => {
    const r = ask(write('unreadable.jsonl', session([{ tool: 'Read', use: { file_path: join(repo, 'short.md') }, result: numbered(SHORT) }], { unreadable: true })), ['never.md']);
    expect(r.completeness).toMatch(/1 part\(s\) of the session's context are unreadable/);
    const s = of(r, 'never.md');
    expect(s.verdict).toBe('unknown');
    expect(s.detail).toMatch(/cannot support an absence/);
  });

  it('no host record at all is unknown for every source, never an absence', () => {
    const r = ask(null, ['never.md', 'short.md'], { recordMissing: 'the host record for session x was pruned' });
    expect(r.sources.map((s) => s.verdict)).toEqual(['unknown', 'unknown']);
    expect(r.sources[0]!.detail).toBe('the host record for session x was pruned');
  });
});

describe('what stayed in the context', () => {
  it('a read the host compacted away says it left, and at which boundary', () => {
    const r = ask(write('compacted.jsonl', session([
      { tool: 'Read', use: { file_path: join(repo, 'skills/notes.md') }, result: numbered(NOTES) },
      { tool: 'Read', use: { file_path: join(repo, 'short.md') }, result: numbered(SHORT) },
    ], { compactAfter: 1 })), ['skills/notes.md', 'short.md']);
    const notes = of(r, 'skills/notes.md').deliveries[0]!;
    expect(notes.retained_to_end).toBe(false);
    expect(notes.left).toBe('no longer observed between calls 1 and 2; compaction recorded at call 2 in that interval');
    expect(of(r, 'short.md').deliveries[0]!.retained_to_end).toBe(true);
  });

  it('renders every source with its verdict and the obeyed limit', () => {
    const r = ask(write('render.jsonl', session([{ tool: 'Read', use: { file_path: join(repo, 'skills/notes.md') }, result: numbered(NOTES) }])), ['skills/notes.md', 'never.md']);
    const text = renderContextReach(r);
    expect(text).toMatch(/^reached_whole +\S*skills\/notes\.md$/m);
    expect(text).toMatch(/^not_in_record +\S*never\.md$/m);
    expect(text).toMatch(/obeyed: not determinable/);
  });
});

/** One observed loss BEFORE any compaction, a new read, an unreadable
 * intermediate call, and a second boundary. The summaries deliberately differ. */
function multiBoundary(): unknown[] {
  const out = session([{ tool: 'Read', use: { file_path: join(repo, 'skills/notes.md') }, result: numbered(NOTES) }], { startup: FRONT });
  const blob = (hash: string, role: string, content: unknown[]) => out.push({ type: 'api-request-blob', sessionId: SESSION, hash, message: { role, content } });
  const req = (i: number, base: string | null, keep: number, tail: string[]) => out.push({ type: 'api-request', sessionId: SESSION, id: `r${i}`, shapeHash: 's0', timestamp: `2026-11-05T15:00:${20 + i}.000Z`, ...(base === null ? {} : { base }), keep, tail });
  const boundary = (i: number, text: string) => {
    out.push({ type: 'system', subtype: 'compact_boundary', timestamp: `2026-11-05T15:00:${20 + i - 1}.500Z`, compactMetadata: { trigger: 'auto' } });
    out.push({ type: 'user', isCompactSummary: true, message: { content: text } });
  };
  blob('task', 'user', [{ type: 'text', text: 'do the next task' }]);
  req(2, null, 0, ['task']); // drops startup AND notes, no compaction
  boundary(3, 'Remember skills/notes.md, which covers writing memory.');
  blob('summary1', 'user', [{ type: 'text', text: 'Remember skills/notes.md, which covers writing memory.' }]);
  blob('action', 'assistant', [{ type: 'tool_use', id: 'act', name: 'Write', input: { file_path: join(repo, 'output.md'), content: 'done' } }]);
  req(3, null, 0, ['summary1', 'action']);
  blob('a2', 'assistant', [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: join(repo, 'skills/notes.md') } }]);
  blob('u2', 'user', [{ type: 'tool_result', tool_use_id: 't2', content: numbered(NOTES) }]);
  req(4, 'r3', 2, ['a2', 'u2']); // reacquisition
  req(5, 'unrecorded', 8, ['missing-blob']);
  req(6, null, 0, ['task']); // first established absence since call 4
  boundary(7, NOTES.split('\n')[0]!); // excerpt, never whole
  blob('summary2', 'user', [{ type: 'text', text: NOTES.split('\n')[0]! }]);
  req(7, null, 0, ['summary2']);
  req(8, 'r7', 1, ['a0', 'u0']); // original delivery returns
  boundary(9, 'the session is finished'); // no model call after this boundary
  return out;
}

describe('time of loss and reacquisition (GP H-2588)', () => {
  it('does not move a pre-compaction loss to a later boundary or erase it on return', () => {
    const r = ask(write('multi-boundary.jsonl', multiBoundary()), ['skills/notes.md', 'CLAUDE.md'], { before: 'act' });
    expect(r.calls).toBe(9); // trailing boundary is not a model call
    const notes = of(r, 'skills/notes.md');
    expect(notes.deliveries).toHaveLength(2);
    expect(notes.deliveries[0]!.retained_to_end).toBe(true);
    expect(notes.deliveries[0]!.losses).toEqual([expect.objectContaining({ after_call: 1, by_call: 2, compactions: [] })]);
    expect(notes.deliveries[0]!.left).toContain('no compaction recorded in that interval');
    expect(notes.deliveries[1]!.losses).toEqual([expect.objectContaining({ after_call: 4, by_call: 6, compactions: [] })]);
    expect(notes.deliveries[1]!.residence!.find((o) => o.call === 5)!.present).toBeNull();
    expect(notes.availability!.map((o) => o.state)).toEqual(['not_observed', 'whole', 'not_observed', 'not_observed', 'whole', 'unknown', 'not_observed', 'partial', 'whole']);
    expect(notes.before_action!.verdict).toBe('reached_before');
    expect(notes.before_action!.availability!.call).toBe(2);
    expect(notes.before_action!.availability!.state).toBe('not_observed');
    expect(of(r, 'CLAUDE.md').deliveries[0]!.losses![0]).toMatchObject({ after_call: 1, by_call: 2, compactions: [] });
    expect(notes.summaries!.map((s) => s.extent)).toEqual(['none', 'partial', 'none']);
    expect(notes.summaries![0]!.mentions_path).toBe(true);
    expect(renderContextReach(r)).toContain('issuing call 2: not_observed');
  });

  it('keeps full positive observations but refuses negative retention over malformed records', () => {
    const path = write('incomplete-multi.jsonl', multiBoundary());
    // An unparseable event might hide an earlier input or boundary.
    writeFileSync(path, '\nnot-json\n', { flag: 'a' });
    const notes = of(ask(path, ['skills/notes.md']), 'skills/notes.md');
    expect(notes.availability![1]!.state).toBe('whole');
    expect(notes.availability![2]!.state).toBe('unknown');
    expect(notes.deliveries[0]!.losses).toEqual([]);
    expect(notes.deliveries[0]!.residence!.find((o) => o.call === 2)!.present).toBeNull();
  });

  it('reads Codex replacement history at each boundary and leaves missing replacement unknown', () => {
    const message = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
    const usage = () => ({ type: 'token_usage_record', payload: { usage: { input_tokens: 100 } } });
    const entries: unknown[] = [
      { type: 'session_meta', payload: { id: SESSION, cwd: repo } },
      { type: 'world_state', payload: { full: true, state: { agents_md: { text: 'host instructions' } } } },
      { type: 'turn_context', payload: { turn_id: 'fixture' } },
      { type: 'response_item', payload: message(NOTES) }, usage(),
      { type: 'compacted', payload: { replacement_history: [message('Remember skills/notes.md')] } }, usage(),
      { type: 'response_item', payload: message(NOTES) }, usage(),
      { type: 'compacted', payload: {} }, usage(),
    ];
    const s = of(ask(write('codex-boundaries.jsonl', entries), ['skills/notes.md']), 'skills/notes.md');
    expect(s.availability!.map((o) => o.state)).toEqual(['whole', 'not_observed', 'whole', 'unknown']);
    expect(s.deliveries[0]!.losses![0]).toMatchObject({ after_call: 0, by_call: 1, compactions: [1] });
    expect(s.availability![3]!.evidence).toContain('the replacement history is missing');
  });

  it('does not claim complete absence over an empty missing chain between readable calls', () => {
    const entries = session([]);
    entries.push({ type: 'api-request', id: 'r1', sessionId: SESSION, shapeHash: 's0', base: 'not-retained', keep: 3, tail: [] });
    entries.push({ type: 'api-request', id: 'r2', sessionId: SESSION, shapeHash: 's0', keep: 0, tail: ['m0', 'm1'] });
    const r = ask(write('missing-middle.jsonl', entries), ['never.md']);
    expect(r.completeness).toContain('the base message list is missing');
    expect(r.sources[0]!.verdict).toBe('unknown');
    expect(r.sources[0]!.availability!.map((o) => o.state)).toEqual(['not_observed', 'unknown', 'not_observed']);
  });
});

// Code-mode execution events are observations; code strings are not. These
// fixtures deliberately put convincing reads in unexecuted code and hidden
// event output so neither can become a false delivery.
import { contextActions } from '../src/context-query.js';
const codex = (steps: { code: string; events?: Record<string, unknown>[]; output?: unknown }[]): unknown[] => {
  const out: unknown[] = [{ type: 'session_meta', payload: { id: SESSION, cwd: repo } }, { type: 'turn_context', payload: { model: 'test', turn_id: 't' } }];
  out.push({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'task' }] } });
  steps.forEach((s, i) => {
    out.push({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: `c${i}`, input: s.code } });
    out.push({ type: 'token_usage_record', payload: { response_id: `r${i}`, usage: { input_tokens: 100 } } });
    for (const item of s.events ?? []) out.push({ type: 'event_msg', payload: { type: 'item_completed', item } });
    if (s.output !== undefined) out.push({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: `c${i}`, output: [{ type: 'input_text', text: JSON.stringify({ output: s.output }) }] } });
  });
  out.push({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } });
  out.push({ type: 'token_usage_record', payload: { response_id: 'last', usage: { input_tokens: 200 } } });
  return out;
};
const commandEvent = (id: string, text = NOTES) => ({ type: 'CommandExecution', id, command: ['/bin/zsh', '-lc', 'cat skills/notes.md'], cwd: `file://${repo}`, status: 'completed', aggregated_output: text, exit_code: 0 });
const actEvent = { type: 'McpToolCall', id: 'action', server: 'helmo', tool: 'helmo_create_ticket', arguments: { title: 'secret title', body: 'SECRET_BODY' }, status: 'completed', result: { content: [] } };

describe('Codex nested execution and before-action reach', () => {
  it('joins executed reads to decoded wrapper output and proves earlier arrival', () => {
    const path = write('nested-before.jsonl', codex([
      { code: 'text(await tools.exec_command(dynamicArgs));', events: [commandEvent('read')], output: NOTES },
      { code: 'await tools.makeTicket(args);', events: [actEvent], output: 'created' },
    ]));
    const s = of(ask(path, ['skills/notes.md'], { before: 'action' }), 'skills/notes.md');
    expect(s.verdict).toBe('reached_whole');
    expect(s.deliveries[0]!.version!.sha256).toHaveLength(64);
    expect(s.before_action!.verdict).toBe('reached_before');
    const a = contextActions(path);
    expect('error' in a).toBe(false);
    expect(JSON.stringify(a)).not.toContain('SECRET_BODY');
    expect(JSON.stringify(a)).not.toContain(NOTES);
  });

  it('a concurrent batch has unknown within-batch delivery ordering', () => {
    const path = write('nested-batch.jsonl', codex([{ code: 'await Promise.all([read(),write()]);', events: [actEvent, commandEvent('read')], output: NOTES }]));
    const s = of(ask(path, ['skills/notes.md'], { before: 'action' }), 'skills/notes.md');
    expect(s.verdict).toBe('reached_whole');
    expect(s.before_action!.verdict).toBe('unknown');
    expect(s.before_action!.detail).toContain('same tool batch');
  });

  it('mentioned but unexecuted commands are opaque, never file reads', () => {
    const path = write('nested-mention.jsonl', codex([{ code: `if(false) await tools.exec_command({cmd:'cat ${repo}/skills/notes.md'});`, output: 'nothing executed' }]));
    const s = of(ask(path, ['skills/notes.md']), 'skills/notes.md');
    expect(s.deliveries).toEqual([]);
    expect(s.verdict).toBe('unknown');
    const a = contextActions(path);
    if ('error' in a) throw new Error(a.error);
    expect(a.actions.map((a) => a.basis)).toEqual(['opaque_wrapper']);
  });

  it('unforwarded event output and missing wrapper results cannot prove delivery', () => {
    for (const output of [undefined, 'result hidden']) {
      const path = write(`hidden-${String(output)}.jsonl`, codex([{ code: 'await read();', events: [commandEvent('read')], output }]));
      const s = of(ask(path, ['skills/notes.md']), 'skills/notes.md');
      expect(s.verdict).not.toBe('reached_whole');
      expect(s.deliveries.some((d) => d.extent === 'whole')).toBe(false);
      if (output === undefined) expect(s.verdict).toBe('unknown');
    }
  });

  it('compares a Claude direct action to the same earlier-delivery question', () => {
    const path = write('claude-before.jsonl', session([
      { tool: 'Read', use: { file_path: join(repo, 'skills/notes.md') }, result: NOTES },
      { tool: 'Write', use: { file_path: '/tmp/result', content: 'result' }, result: 'ok' },
    ]));
    const s = of(ask(path, ['skills/notes.md'], { before: 't1' }), 'skills/notes.md');
    expect(s.before_action!.verdict).toBe('reached_before');
  });
});


it('a shell command with a dynamic source path cannot establish absence', () => {
  const event = { ...commandEvent('dynamic'), command: ['/bin/zsh', '-lc', 'cat "$SOURCE_FILE"'] };
  const path = write('dynamic-shell.jsonl', codex([{ code: 'await tools.exec_command(args);', events: [event], output: 'opaque result' }]));
  const s = of(ask(path, ['skills/notes.md']), 'skills/notes.md');
  expect(s.verdict).toBe('unknown');
});
